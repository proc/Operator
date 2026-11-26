'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');

test('rewind restores conversation and per-message file checkpoints', async () => {
  // Turn 1 creates a.txt; turn 2 edits a.txt and creates b.txt; turn 3 edits b.txt.
  const mock = await startMock((req) => {
    const users = req.messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('['));
    const last = users.at(-1).content;
    const afterLastUser = req.messages.slice(req.messages.lastIndexOf(users.at(-1)) + 1);
    if (afterLastUser.length) return { content: `done ${last}` };
    if (last === 'one') return { tool_calls: [{ name: 'write_file', args: { path: 'a.txt', content: 'A1' } }] };
    if (last === 'two') return { tool_calls: [{ name: 'read_file', args: { path: 'a.txt' } }, { name: 'write_file', args: { path: 'a.txt', content: 'A2' } }, { name: 'write_file', args: { path: 'b.txt', content: 'B1' } }] };
    if (last === 'three') return { tool_calls: [{ name: 'read_file', args: { path: 'b.txt' } }, { name: 'write_file', args: { path: 'b.txt', content: 'B2' } }] };
    return { content: 'ok' };
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const session = { id: 's', cwd, messages: [], mode: 'bypass', model: 'm' };
  const agent = new Agent({ session, getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }), emit: () => {}, requestPermission: async () => ({ decision: 'allow' }) });
  const run = async (t) => { agent.send(t); while (agent.running) await new Promise((r) => setTimeout(r, 5)); };
  await run('one'); await run('two'); await run('three');
  const f = (n) => (fs.existsSync(path.join(cwd, n)) ? fs.readFileSync(path.join(cwd, n), 'utf8') : null);
  assert.deepStrictEqual([f('a.txt'), f('b.txt')], ['A2', 'B2']);
  const userId = (t) => session.messages.find((m) => m.role === 'user' && m.content === t)._id;

  // Code-only rewind to before "three": b.txt back to B1, conversation kept.
  const info = agent.rewindInfo(userId('three'));
  assert.strictEqual(info.files.length, 1);
  let r = await agent.rewind(userId('three'), { conversation: false, code: true });
  assert.deepStrictEqual([f('a.txt'), f('b.txt')], ['A2', 'B1']);
  assert.ok(session.messages.some((m) => m.content === 'three'));

  // Full rewind to before "two": a.txt -> A1, b.txt deleted, messages truncated.
  r = await agent.rewind(userId('two'));
  assert.deepStrictEqual([f('a.txt'), f('b.txt')], ['A1', null]);
  assert.strictEqual(r.message.content, 'two');
  assert.strictEqual(session.messages.at(-1).content, 'done one');
  assert.ok(!session.messages.some((m) => m.content === 'two'));

  // Conversation continues normally afterwards.
  await run('two');
  assert.deepStrictEqual([f('a.txt'), f('b.txt')], ['A2', 'B1']);
  mock.server.close();
});
