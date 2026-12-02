'use strict';
// Stopping, renaming and deleting a session's sub-agents (sidebar row menu and the sub-agent view).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');

const isSub = (req) => /You are a sub-agent/.test(req.messages[0].content);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const toolCount = (req) => req.messages.filter((m) => m.role === 'tool').length;

async function setup(responder) {
  const mock = await startMock(responder);
  const session = { id: 'parent1', title: 'Parent', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-submgr-')), messages: [], mode: 'bypass', model: 'm' };
  const events = [];
  const agent = new Agent({
    session, persist: () => {},
    getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false, backgroundResume: false }),
    emit: (type, p) => events.push({ type, ...p }), requestPermission: async () => ({ decision: 'allow' }),
  });
  const until = async (pred, ms = 5000) => { const t = Date.now(); while (!pred() && Date.now() - t < ms) await wait(10); };
  return { mock, session, agent, events, until };
}

/** Two background sub-agents: "Quick" finishes at once, "Slow" waits for release(). */
async function twoBackground(t) {
  let release;
  const gate = new Promise((r) => { release = r; });
  const env = await setup(async (req) => {
    if (isSub(req)) { if (/slow/.test(req.messages[1].content)) await gate; return { content: 'report' }; }
    if (toolCount(req) === 0) return { tool_calls: [
      { name: 'task', args: { description: 'Quick', prompt: 'quick one', run_in_background: true } },
      { name: 'task', args: { description: 'Slow', prompt: 'slow one', run_in_background: true } },
    ] };
    return { content: 'started both' };
  });
  t.after(() => { release(); env.agent.dispose(); env.mock.server.close(); });
  env.agent.send('start two');
  const byLabel = (l) => env.session.subagents?.find((r) => r.label === l);
  await env.until(() => byLabel('Quick')?.status === 'done' && byLabel('Slow') && !env.agent.running);
  return { ...env, release, byLabel };
}

test('deleting a finished sub-agent drops it and its background-task entry', async (t) => {
  const { agent, session, events, byLabel } = await twoBackground(t);
  const quick = byLabel('Quick');
  assert.strictEqual(agent.jobs.list().length, 2);
  assert.strictEqual(agent.removeSubagent(quick.id), true);
  assert.deepStrictEqual(session.subagents.map((r) => r.label), ['Slow']);
  assert.deepStrictEqual(agent.jobs.list().map((j) => j.label), ['Slow']);
  assert.deepStrictEqual(events.filter((e) => e.type === 'jobs').at(-1).subagents.map((r) => r.label), ['Slow'], 'the sidebar heard');
  assert.strictEqual(agent.removeSubagent(quick.id), false, 'already gone');
});

test('deleting a working sub-agent stops it first; stop alone keeps it', async (t) => {
  const { agent, session, byLabel } = await twoBackground(t);
  const slow = byLabel('Slow');
  assert.strictEqual(agent.stopSubagent(byLabel('Quick').id), false, 'a finished one has nothing to stop');
  assert.strictEqual(agent.stopSubagent(slow.id), true);
  assert.strictEqual(slow.status, 'cancelled');
  assert.ok(session.subagents.includes(slow), 'stopped, not deleted');

  // Messaged again, it works again; deleting it now stops it and removes it.
  agent.messageSubagent(slow.id, 'try again');
  assert.strictEqual(slow.status, 'running');
  const jobId = slow.jobId;
  assert.strictEqual(agent.removeSubagent(slow.id), true);
  assert.ok(!session.subagents.includes(slow));
  assert.strictEqual(agent.jobs.get(jobId), undefined);
  assert.strictEqual(agent.liveSubs.size, 0);
});

test('clearing finished sub-agents keeps the ones still working', async (t) => {
  const { agent, session } = await twoBackground(t);
  assert.strictEqual(agent.clearFinishedSubagents(), 1);
  assert.deepStrictEqual(session.subagents.map((r) => r.label), ['Slow']);
  assert.strictEqual(agent.subagentList()[0].status, 'running');
  assert.strictEqual(agent.clearFinishedSubagents(), 0);
});

test('renaming a sub-agent updates its record, the sidebar list and its background-task entry', async (t) => {
  const { agent, byLabel, events } = await twoBackground(t);
  const slow = byLabel('Slow');
  assert.strictEqual(agent.renameSubagent(slow.id, '  Check   the tests  '), true);
  assert.strictEqual(slow.label, 'Check the tests');
  assert.strictEqual(agent.subagentList().find((r) => r.id === slow.id).label, 'Check the tests');
  assert.ok(agent.jobs.list().some((j) => j.label === 'Check the tests'));
  assert.strictEqual(events.filter((e) => e.type === 'jobs').at(-1).subagents.find((r) => r.id === slow.id).label, 'Check the tests');
  assert.throws(() => agent.renameSubagent(slow.id, '   '), /needs a name/);
  assert.throws(() => agent.renameSubagent('sub_nope', 'x'), /no longer on this session/);
});

test('deleting a foreground sub-agent mid-run tells the main agent it was stopped', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { mock, session, agent, until } = await setup(async (req) => {
    if (isSub(req)) { await gate; return { content: 'late' }; }
    if (toolCount(req) === 0) return { tool_calls: [{ name: 'task', args: { description: 'Fg', prompt: 'work' } }] };
    return { content: 'carried on' };
  });
  t.after(() => { release(); mock.server.close(); });
  agent.send('go');
  await until(() => session.subagents?.length && mock.requests.some(isSub));
  agent.removeSubagent(session.subagents[0].id);
  await until(() => !agent.running);
  const tool = session.messages.find((m) => m.role === 'tool');
  assert.match(tool.content, /The user stopped this sub-agent/);
  assert.strictEqual(session.subagents.length, 0);
  assert.strictEqual(session.messages.at(-1).content, 'carried on');
});

test('a sub-agent from before a restart never takes a new job with the same id with it', async (t) => {
  const { mock, session, agent } = await setup(async () => ({ content: 'x' }));
  t.after(() => mock.server.close());
  const other = agent.jobs.start({ kind: 'shell', label: 'npm run dev' }); // task ids restart at 1 after a relaunch
  agent.jobs.finish(other.id, { status: 'done' });
  session.subagents = [{ id: 'sub_old', jobId: other.id, label: 'Old', status: 'done', started: 1, messages: [{ role: 'user', content: 'hi' }] }];
  assert.strictEqual(agent.stopSubagent('sub_old'), false);
  assert.strictEqual(agent.removeSubagent('sub_old'), true);
  assert.ok(agent.jobs.get(other.id), 'the unrelated job is still listed');
});

test('sidebar: a renamed sub-agent redraws its row', async () => {
  const { subagentsKey } = await import('../src/renderer/subagents.js');
  const list = [{ id: 'a', status: 'done', label: 'One' }];
  assert.notStrictEqual(subagentsKey(list), subagentsKey([{ ...list[0], label: 'Two' }]));
});
