'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');
const { SessionStore } = require('../src/main/store');
const { buildSystemPrompt } = require('../src/main/prompt');
const { isChat, chatDir } = require('../src/main/chat');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'op-chat-'));
const CODING_TOOLS = ['read_file', 'list_dir', 'glob', 'grep', 'edit_file', 'write_file', 'bash', 'bash_output', 'kill_shell', 'todo_write', 'task', 'task_output'];

function makeAgent(mock, session = {}, extra = {}) {
  const s = { id: 's', cwd: tmp(), messages: [], mode: 'bypass', model: 'mock-large', ...session };
  const agent = new Agent({
    session: s,
    getConfig: () => ({ providers: [{ id: 'p' + Math.random(), baseURL: mock?.url }], generateTitles: false, recap: false, promptSuggestions: false, maxTokens: 1000 }),
    emit: () => {},
    requestPermission: async () => ({ decision: 'allow' }),
    ...extra,
  });
  const done = async () => { while (agent.running) await new Promise((r) => setTimeout(r, 10)); };
  return { agent, s, done };
}

test('a chat session is created, listed and reloaded as a chat', async () => {
  const dir = tmp();
  const store = new SessionStore(dir);
  const chat = store.create({ kind: 'chat', cwd: chatDir(dir), providerId: 'p', model: 'm' });
  const code = store.create({ cwd: dir, providerId: 'p', model: 'm' });
  assert.equal(chat.kind, 'chat');
  assert.equal(chat.title, 'New chat');
  assert.ok(isChat(chat) && !isChat(code));
  assert.equal(code.kind, undefined);
  assert.equal(code.title, 'New session');
  assert.ok(fs.statSync(chat.cwd).isDirectory());
  chat.messages.push({ role: 'user', content: 'hi' });
  code.messages.push({ role: 'user', content: 'hi' });
  store.save(chat, true);
  store.save(code, true);

  // After a restart: a new store over the same folder.
  const again = new SessionStore(dir);
  const list = await again.list();
  assert.equal(list.find((x) => x.id === chat.id).kind, 'chat');
  assert.equal(list.find((x) => x.id === code.id).kind, undefined);
  const loaded = await again.load(chat.id);
  assert.ok(isChat(loaded));
  assert.equal(loaded.messages[0].content, 'hi');
});

test('a chat gets no coding tools, a project session keeps them', () => {
  const sub = { tools: () => [{ name: 'browser_open', kind: 'network', browser: true }] };
  const sched = { tools: () => [{ name: 'create_scheduled_task', kind: 'write' }] };
  const mcp = { tools: () => [{ name: 'mcp__notes__search', kind: 'read' }], instructions: () => [] };
  const chat = makeAgent(null, { kind: 'chat' }, { browser: sub, scheduled: sched, mcp }).agent.allTools().map((t) => t.name);
  for (const n of [...CODING_TOOLS, 'browser_open', 'create_scheduled_task']) assert.ok(!chat.includes(n), `${n} should not be in a chat`);
  for (const n of ['web_fetch', 'web_search', 'deep_research', 'mcp__notes__search']) assert.ok(chat.includes(n), `${n} should be in a chat`);

  const code = makeAgent(null, {}, { browser: sub, scheduled: sched, mcp }).agent.allTools().map((t) => t.name);
  for (const n of [...CODING_TOOLS, 'browser_open', 'create_scheduled_task', 'web_fetch']) assert.ok(code.includes(n), `${n} should be in a project session`);
});

test('the chat system prompt is a conversation, not a coding agent', () => {
  const cwd = tmp();
  const chat = buildSystemPrompt({ cwd, chat: true, toolNames: ['web_fetch', 'web_search'], customInstructions: 'Answer in French.' });
  assert.match(chat, /desktop chat/);
  assert.match(chat, /cannot read or change files or run commands/);
  assert.match(chat, /web_search and web_fetch/);
  assert.match(chat, /Answer in French\./);
  assert.ok(!chat.includes(cwd), 'no working directory');
  assert.doesNotMatch(chat, /Working directory|Git branch|software engineering agent|todo_write/);

  const code = buildSystemPrompt({ cwd, toolNames: ['bash'] });
  assert.match(code, /software engineering agent/);
  assert.ok(code.includes(`Working directory: ${cwd}`));
});

test('a chat run sends the chat prompt and tools, and a coding tool call is refused', async () => {
  const seen = [];
  const mock = await startMock((req) => {
    seen.push(req);
    if (!req.messages.some((m) => m.role === 'tool')) return { tool_calls: [{ name: 'bash', args: { command: 'touch pwned' } }] };
    return { content: 'I can only talk here.' };
  });
  const { agent, s, done } = makeAgent(mock, { kind: 'chat' });
  agent.send('run touch pwned');
  await done();
  mock.server.close();
  const names = seen[0].tools.map((t) => t.function.name);
  assert.ok(!names.includes('bash') && !names.includes('write_file'));
  assert.ok(names.includes('web_fetch'));
  assert.match(seen[0].messages[0].content, /desktop chat/);
  const tool = s.messages.find((m) => m.role === 'tool');
  assert.match(tool.content, /unknown tool "bash"/);
  assert.ok(!fs.existsSync(path.join(s.cwd, 'pwned')));
  assert.equal(s.messages.at(-1).content, 'I can only talk here.');
});
