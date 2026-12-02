'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');
const { SessionStore } = require('../src/main/store');
const subagents = require('../src/main/subagents');

const isSub = (req) => /You are a sub-agent/.test(req.messages[0].content);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const toolCount = (req) => req.messages.filter((m) => m.role === 'tool').length;

async function setup(responder) {
  const mock = await startMock(responder);
  const session = { id: 'parent1', title: 'Parent', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-sub-')), messages: [], mode: 'bypass', model: 'm' };
  const events = [];
  let saves = 0;
  const agent = new Agent({
    session, persist: () => { saves++; },
    getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }),
    emit: (type, p) => events.push({ type, ...p }), requestPermission: async () => ({ decision: 'allow' }),
  });
  const idle = async () => { while (agent.running) await wait(5); };
  const until = async (pred, ms = 5000) => { const t = Date.now(); while (!pred() && Date.now() - t < ms) await wait(10); };
  return { mock, session, agent, events, idle, until, saves: () => saves };
}

test('a sub-agent is recorded on the session that started it, with its transcript', async (t) => {
  const { mock, session, agent, events, idle, saves } = await setup(async (req) => {
    if (isSub(req)) return toolCount(req) === 0 ? { tool_calls: [{ name: 'list_dir', args: { path: '.' } }] } : { content: 'Report: the folder is empty.' };
    if (toolCount(req) === 0) return { tool_calls: [{ name: 'task', args: { description: 'Look at the folder', prompt: 'List the folder and report.' } }] };
    return { content: 'The sub-agent says it is empty.' };
  });
  t.after(() => mock.server.close());
  agent.send('what is in this folder? use a sub-agent');
  await idle();

  assert.strictEqual(session.subagents.length, 1);
  const rec = session.subagents[0];
  assert.match(rec.id, /^sub_/);
  assert.strictEqual(rec.label, 'Look at the folder');
  assert.strictEqual(rec.status, 'done');
  assert.strictEqual(rec.background, false);
  assert.strictEqual(rec.steps, 1);
  assert.ok(rec.ended >= rec.started);
  assert.strictEqual(rec.result, 'Report: the folder is empty.');
  // Its own conversation: the prompt, the tool call and its result, the report.
  assert.strictEqual(rec.messages[0].content, 'List the folder and report.');
  assert.ok(rec.messages.some((m) => m.tool_calls?.[0]?.function.name === 'list_dir'));
  assert.ok(rec.messages.some((m) => m.role === 'tool'));
  assert.strictEqual(rec.messages.at(-1).content, 'Report: the folder is empty.');
  // The task tool call it came from.
  const call = session.messages.find((m) => m.tool_calls?.[0]?.function.name === 'task').tool_calls[0];
  assert.strictEqual(rec.toolCallId, call.id);
  assert.ok(saves() > 0, 'the session was saved');

  // The sidebar heard about it while it ran, and when it finished.
  const withSubs = events.filter((e) => e.type === 'jobs' && e.subagents?.length);
  assert.ok(withSubs.some((e) => e.subagents[0].status === 'running' && e.subagents[0].jobId), 'running, and stoppable');
  assert.strictEqual(withSubs.at(-1).subagents[0].status, 'done');
  assert.strictEqual(withSubs.at(-1).subagents[0].jobId, null);
  assert.strictEqual(withSubs.at(-1).subagents[0].messages, undefined, 'summaries carry no transcript');

  // Loading its transcript.
  const d = subagents.detail(session, rec.id, agent.liveSubs);
  assert.strictEqual(d.label, 'Look at the folder');
  assert.strictEqual(d.prompt, 'List the folder and report.');
  assert.strictEqual(d.sessionId, 'parent1');
  assert.strictEqual(d.messages.length, rec.messages.length);
  assert.strictEqual(subagents.detail(session, 'sub_nope'), null);
});

test('a background sub-agent is recorded too, and a stopped one shows as stopped', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { mock, session, agent, idle, until } = await setup(async (req) => {
    if (isSub(req)) { await gate; return { content: 'late report' }; }
    if (toolCount(req) === 0) return { tool_calls: [{ name: 'task', args: { description: 'Slow research', prompt: 'Take your time.', run_in_background: true } }] };
    return { content: 'Started it.' };
  });
  t.after(() => { release(); mock.server.close(); });
  agent.send('go');
  await idle();
  const [sum] = agent.subagentList();
  assert.strictEqual(sum.status, 'running');
  assert.strictEqual(sum.background, true);
  assert.ok(sum.jobId);
  assert.ok(agent.jobs.cancel(sum.jobId));
  await until(() => session.subagents[0].status !== 'running');
  assert.strictEqual(session.subagents[0].status, 'cancelled');
  assert.strictEqual(agent.subagentList()[0].jobId, null);
});

test('sub-agents survive a restart: listed with their session and their transcript loads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-sub-store-'));
  const store = new SessionStore(dir);
  const s = store.create({ cwd: dir, providerId: 'p', model: 'm' });
  s.messages.push({ role: 'user', content: 'hi', _id: 'u1' });
  const done = subagents.record(s, { id: 'task_1', label: 'Finished one', detail: 'do it', started: 1000, messages: [{ role: 'user', content: 'do it' }, { role: 'assistant', content: 'did it' }] });
  subagents.sync(done, { status: 'done', ended: 2000, steps: 0, result: 'did it' });
  subagents.record(s, { id: 'task_2', label: 'Cut off', detail: 'long job', started: 3000, messages: [{ role: 'user', content: 'long job' }] });
  store.save(s, true);

  const again = new SessionStore(dir); // a fresh process: nothing cached, nothing live
  const [listed] = await again.list();
  assert.deepStrictEqual(listed.subagents.map((r) => [r.label, r.status]), [['Finished one', 'done'], ['Cut off', 'cancelled']]);
  assert.ok(listed.subagents.every((r) => r.messages === undefined && r.jobId === null));
  const loaded = await again.load(s.id);
  const d = subagents.detail(loaded, done.id);
  assert.deepStrictEqual(d.messages.map((m) => m.content), ['do it', 'did it']);
  assert.strictEqual(d.result, 'did it');
  // The session as sent to the window leaves the transcripts out.
  const stripped = subagents.stripTranscripts(loaded);
  assert.strictEqual(stripped.subagents.length, 2);
  assert.ok(stripped.subagents.every((r) => r.messages === undefined));
  assert.ok(loaded.subagents[0].messages.length, 'the stored session keeps them');
  // Deleting the session removes its sub-agents with it.
  await again.remove(s.id);
  assert.deepStrictEqual(await again.list(), []);
});

test('the list per session is bounded, dropping the oldest finished first', () => {
  const s = {};
  const first = subagents.record(s, { id: 'a', label: 'running one', started: 1 });
  for (let i = 0; i < subagents.MAX_PER_SESSION + 5; i++) subagents.sync(subagents.record(s, { id: `t${i}`, label: `n${i}`, started: 2 + i }), { status: 'done', ended: 3 + i });
  assert.strictEqual(s.subagents.length, subagents.MAX_PER_SESSION);
  assert.ok(s.subagents.includes(first), 'a running one is kept');
  assert.strictEqual(s.subagents.at(-1).label, `n${subagents.MAX_PER_SESSION + 4}`);
});

test('sidebar: which sub-agent rows show', async () => {
  const { subagentsOpen, visibleSubagents, subagentsKey, parseSubOpen } = await import('../src/renderer/subagents.js');
  const done = (id, started) => ({ id, status: 'done', started });
  const list = [done('a', 1), done('b', 2), { id: 'c', status: 'running', started: 3 }];
  // Open while something works, folded once the turn is over, the user's choice wins.
  assert.strictEqual(subagentsOpen([], { parentRunning: true }), false);
  assert.strictEqual(subagentsOpen(list), true);
  assert.strictEqual(subagentsOpen([done('a', 1)]), false);
  assert.strictEqual(subagentsOpen([done('a', 1)], { parentRunning: true }), true);
  assert.strictEqual(subagentsOpen([done('a', 1)], { activeId: 'a' }), true);
  assert.strictEqual(subagentsOpen(list, { choice: false }), false);
  assert.strictEqual(subagentsOpen([done('a', 1)], { choice: true }), true);
  // Capped to the latest few (oldest first), keeping running and open ones.
  const many = Array.from({ length: 9 }, (_, i) => done(`s${i}`, i));
  many[0].status = 'running';
  const v = visibleSubagents(many, { limit: 3, activeId: 's1' });
  assert.deepStrictEqual(v.rows.map((r) => r.id), ['s0', 's1', 's6', 's7', 's8']);
  assert.strictEqual(v.hidden, 4);
  assert.strictEqual(visibleSubagents(many, { limit: 3, all: true }).rows.length, 9);
  assert.notStrictEqual(subagentsKey(list), subagentsKey([...list.slice(0, 2), { ...list[2], status: 'done' }]));
  assert.deepStrictEqual(parseSubOpen('nonsense'), {});
  assert.deepStrictEqual(parseSubOpen('{"x":true}'), { x: true });
});
