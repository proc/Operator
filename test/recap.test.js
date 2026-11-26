'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');
const { starterSuggestions } = require('../src/main/starters');

const isRecap = (req) => !req.tools && /reviewing one turn of a coding-agent session/.test(req.messages[0].content);
const RECAP = JSON.stringify({ summary: 'Created hello.txt with a greeting and listed the folder. Nothing was tested.', next_steps: ['Add a test for hello.txt', 'Commit the change'], suggestion: 'Now add a README' });

async function setup(responder, cfgExtra = {}) {
  const mock = await startMock(responder);
  const session = { id: 's', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-recap-')), messages: [], mode: 'bypass', model: 'm' };
  const events = [];
  const agent = new Agent({ session, getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, ...cfgExtra }), emit: (type, p) => events.push({ type, ...p }), requestPermission: async () => ({ decision: 'allow' }) });
  const idle = async () => { while (agent.running) await new Promise((r) => setTimeout(r, 5)); };
  const settle = async (pred) => { for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10)); };
  return { mock, session, agent, events, idle, settle };
}
const nAssistant = (req) => req.messages.filter((m) => m.role === 'assistant').length;

test('a task run gets a recap card, next steps and a prompt suggestion', async () => {
  const { mock, session, agent, events, idle, settle } = await setup((req) => {
    if (isRecap(req)) return { content: RECAP };
    const n = nAssistant(req);
    if (n === 0) return { tool_calls: [{ name: 'write_file', args: { path: 'hello.txt', content: 'hi\n' } }] };
    if (n === 1) return { tool_calls: [{ name: 'list_dir', args: { path: '.' } }] };
    return { content: 'Done: created hello.txt.' };
  });
  agent.send('make a hello file');
  await idle();
  await settle(() => session.suggestion);
  const recap = session.messages.find((m) => m._ui === 'recap');
  assert.ok(recap, 'recap message added');
  assert.match(recap._recap.summary, /Created hello.txt/);
  assert.deepStrictEqual(recap._recap.next, ['Add a test for hello.txt', 'Commit the change']);
  assert.deepStrictEqual(recap._recap.files, [{ path: 'hello.txt', added: 1, removed: 0 }]);
  assert.strictEqual(recap._recap.tools, 2);
  assert.strictEqual(session.suggestion, 'Now add a README');
  assert.ok(events.some((e) => e.type === 'suggestion' && e.text === 'Now add a README'));
  // The recap call saw the turn, including the tool calls.
  assert.match(mock.requests.find(isRecap).messages[0].content, /write_file/);

  // The next run clears the suggestion and never sends the recap card to the model.
  agent.send('thanks');
  await idle();
  const next = mock.requests.filter((r) => r.tools).at(-1);
  assert.ok(!next.messages.some((m) => /Nothing was tested/.test(m.content || '')));
  assert.ok(events.some((e) => e.type === 'suggestion' && e.text === ''));
  mock.server.close();
});

test('a plain answer gets a suggestion but no recap card', async () => {
  const { mock, session, agent, idle, settle } = await setup((req) => (isRecap(req) ? { content: '{"suggestion": "Show me an example"}' } : { content: 'A closure captures variables.' }));
  agent.send('what is a closure?');
  await idle();
  await settle(() => session.suggestion);
  assert.strictEqual(session.suggestion, 'Show me an example');
  assert.ok(!session.messages.some((m) => m._ui === 'recap'));
  assert.ok(!/"summary"/.test(mock.requests.find(isRecap).messages[0].content), 'no summary requested');
  mock.server.close();
});

test('turned off in settings, no extra model call is made', async () => {
  const { mock, agent, idle } = await setup(() => ({ content: 'hi' }), { recap: false, promptSuggestions: false });
  agent.send('hello');
  await idle();
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(mock.requests.length, 1);
  mock.server.close();
});

test('a recap that arrives after the user moved on is dropped', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { mock, session, agent, idle } = await setup(async (req) => {
    if (isRecap(req)) { await gate; return { content: RECAP }; }
    if (nAssistant(req) === 0 && req.messages.filter((m) => m.role === 'user').length === 1) return { tool_calls: [{ name: 'list_dir', args: { path: '.' } }, { name: 'glob', args: { pattern: '*' } }] };
    return { content: 'ok' };
  }, { promptSuggestions: false });
  agent.send('look around');
  await idle();
  agent.send('actually, something else');
  await idle();
  release();
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(!session.messages.some((m) => m._ui === 'recap'));
  assert.strictEqual(session.suggestion, undefined);
  mock.server.close();
});

test('starter suggestions follow the workspace', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'op-start-'));
  assert.deepStrictEqual(starterSuggestions(empty).map((s) => s.title), ['Start a new project']);
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'op-start-'));
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const titles = starterSuggestions(proj).map((s) => s.title);
  assert.ok(titles.includes('Run the tests'));
  assert.ok(titles.includes('Write AGENTS.md'));
  fs.writeFileSync(path.join(proj, 'AGENTS.md'), '# x');
  assert.ok(!starterSuggestions(proj).map((s) => s.title).includes('Write AGENTS.md'));
});

test('there is always a prompt suggestion: empty or failed suggestion calls, errors and interruptions fall back', async (t) => {
  // The model offers no suggestion: use its first next step, or a plain follow-up.
  {
    const { mock, session, agent, idle, settle } = await setup((req) => (isRecap(req) ? { content: JSON.stringify({ suggestion: '' }) } : { content: 'Paris is the capital of France.' }));
    t.after(() => mock.server.close());
    agent.send('capital of France?');
    await idle(); await settle(() => session.suggestion);
    assert.strictEqual(session.suggestion, 'Tell me more');
  }
  // The suggestion call fails outright.
  {
    const { mock, session, agent, idle, settle } = await setup((req) => (isRecap(req) ? { status: 400, error: 'boom' } : { content: 'ok' }));
    t.after(() => mock.server.close());
    agent.send('hi');
    await idle(); await settle(() => session.suggestion);
    assert.strictEqual(session.suggestion, 'Tell me more');
  }
  // The run itself fails.
  {
    const { mock, session, agent, idle, settle } = await setup(() => ({ status: 400, error: 'bad request' }));
    t.after(() => mock.server.close());
    agent.send('hi');
    await idle(); await settle(() => session.suggestion);
    assert.strictEqual(session.suggestion, 'Try that again');
  }
  // The user interrupts it.
  {
    const { mock, session, agent, idle, settle } = await setup(async () => { await new Promise((r) => setTimeout(r, 400)); return { content: 'late' }; });
    t.after(() => mock.server.close());
    agent.send('hi');
    await new Promise((r) => setTimeout(r, 60));
    agent.abort();
    await idle(); await settle(() => session.suggestion);
    assert.strictEqual(session.suggestion, 'Continue where you left off');
  }
});

test('a reopened session without a suggestion gets one on request', async (t) => {
  const { mock, session, agent } = await setup((req) => (isRecap(req) ? { content: JSON.stringify({ suggestion: 'Add error handling' }) } : { content: 'x' }));
  t.after(() => mock.server.close());
  session.messages.push({ role: 'user', content: 'write a parser', _id: 'u' }, { role: 'assistant', content: 'Here is a parser.', _id: 'a' });
  await agent.suggestNow();
  assert.strictEqual(session.suggestion, 'Add error handling');
  assert.ok(!session.messages.some((m) => m._ui === 'recap'), 'no recap card for an old turn');
});

test('every starter has a short suggestion', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-starters-'));
  for (const list of [starterSuggestions(dir), (fs.writeFileSync(path.join(dir, 'a.js'), ''), starterSuggestions(dir))]) {
    assert.ok(list.length);
    for (const s of list) assert.ok(s.suggest && s.suggest.length <= 60, JSON.stringify(s));
  }
});
