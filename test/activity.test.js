'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { describeActivity } = require('../src/main/activity');

test('describes tool calls in plain words', () => {
  assert.strictEqual(describeActivity('read_file', { path: '/a/b/agent.js' }), 'Reading agent.js');
  assert.strictEqual(describeActivity('edit_file', { path: 'src\\renderer\\styles.css' }), 'Editing styles.css');
  assert.strictEqual(describeActivity('bash', { command: 'npm test\necho done' }), 'Running npm test');
  assert.strictEqual(describeActivity('grep', { pattern: 'renderStatus' }), 'Searching for “renderStatus”');
  assert.strictEqual(describeActivity('web_fetch', { url: 'https://www.example.com/a?b=1' }), 'Fetching example.com');
  assert.strictEqual(describeActivity('task', { description: 'Find usages' }), 'Starting a sub-agent: Find usages');
});

test('degrades when arguments are missing or partial', () => {
  assert.strictEqual(describeActivity('read_file'), 'Reading a file');
  assert.strictEqual(describeActivity('bash', {}), 'Running a command');
  assert.strictEqual(describeActivity('web_fetch', null), 'Fetching a page');
  assert.strictEqual(describeActivity('mcp__github__create_issue', {}), 'Using github: create issue');
  assert.strictEqual(describeActivity(''), 'Preparing the next step');
});

test('keeps long values short', () => {
  const s = describeActivity('bash', { command: 'x'.repeat(300) });
  assert.ok(s.length < 70 && s.endsWith('…'));
});

test('the agent reports what it is doing, not the tool name', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { startMock } = require('./mock-server');
  const { Agent } = require('../src/main/agent');
  const mock = await startMock((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'write_file', args: { path: 'notes/hello-world.txt', content: 'hi\n' } }] };
    if (n === 1) return { tool_calls: [{ name: 'bash', args: { command: 'cat notes/hello-world.txt' } }] };
    return { content: 'All done.' };
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const statuses = [];
  const config = { providers: [{ id: 'm', baseURL: mock.url, apiKey: 'k' }], activeProviderId: 'm', generateTitles: false, recap: false, promptSuggestions: false };
  const agent = new Agent({
    session: { id: 't', cwd, messages: [], mode: 'bypass', model: 'mock-model' },
    getConfig: () => config,
    emit: (type, p) => { if (type === 'state' && p.status) statuses.push(p.status); },
    requestPermission: async () => ({ decision: 'allow' }),
  });
  agent.send('do it');
  await new Promise((r) => { const iv = setInterval(() => { if (!agent.running) { clearInterval(iv); r(); } }, 10); });
  mock.server.close();
  assert.ok(statuses.includes('Writing hello-world.txt…'), statuses.join(' | '));
  assert.ok(statuses.includes('Running cat notes/hello-world.txt…'), statuses.join(' | '));
  assert.ok(statuses.includes('Writing the reply…'), statuses.join(' | '));
  // The file name appears whole or not at all while the call streams in.
  assert.ok(statuses.filter((s) => s.startsWith('Writing ') && s !== 'Writing the reply…').every((s) => s === 'Writing a file…' || s === 'Writing hello-world.txt…'), statuses.join(' | '));
  assert.ok(!statuses.some((s) => /^(Running (bash|write_file)|Preparing )/.test(s)), statuses.join(' | '));
});
