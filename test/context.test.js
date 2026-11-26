'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Agent } = require('../src/main/agent');

function agentWith(messages, extra = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ctx-'));
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# Rules\n' + 'Use tabs. '.repeat(200));
  const session = { id: 's', cwd, messages, mode: 'default', model: 'm', contextWindow: 100000, ...extra };
  const cfg = { providers: [{ id: 'p', baseURL: 'http://127.0.0.1:9/v1', contextWindowOverride: 100000 }], customInstructions: 'Be brief.', compactThreshold: 0.8 };
  const a = new Agent({ session, getConfig: () => cfg, emit: () => {}, requestPermission: async () => ({ decision: 'allow' }) });
  a.contextWindow = () => 100000;
  return a;
}

test('context breakdown splits prompt, tools and messages and adds up', () => {
  const msgs = [
    { role: 'user', content: 'hello '.repeat(300), _id: '1' },
    { role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }], _id: '2' },
    { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(9000), _id: '3' },
    { role: 'user', content: 'notice', _ui: 'info', _id: '4' },
  ];
  const d = agentWith(msgs).contextBreakdown();
  const by = Object.fromEntries(d.categories.map((c) => [c.key, c]));
  assert.ok(by.tools.tokens > 1000, 'built-in tool schemas counted');
  assert.ok(by.tools.children.some((c) => c.label === 'bash'));
  assert.strictEqual(by.mcp.tokens, 0);
  assert.ok(by.system.tokens > 200);
  assert.ok(by.project.tokens > 400 && by.project.tokens < 700, `project ${by.project.tokens}`);
  assert.ok(by.custom.tokens > 0);
  const kids = Object.fromEntries(by.messages.children.map((c) => [c.label, c]));
  assert.ok(kids['Tool results'].tokens > kids['Your messages'].tokens);
  assert.strictEqual(kids['Tool calls'].count, 1);
  assert.strictEqual(d.largest[0].label, 'read_file');
  assert.strictEqual(d.used, d.categories.reduce((n, c) => n + c.tokens, 0));
  assert.strictEqual(d.buffer, 20000);
  assert.strictEqual(d.free, 100000 - d.used - 20000);
  assert.strictEqual(d.exact, false);
});

test('reported prompt size calibrates the message estimate', () => {
  const msgs = [{ role: 'user', content: 'hi '.repeat(1000), _id: '1' }, { role: 'assistant', content: 'yo', _id: '2' }];
  const est = agentWith(msgs).contextBreakdown();
  const d = agentWith(msgs, { contextTokens: est.used + 5000 }).contextBreakdown();
  assert.strictEqual(d.exact, true);
  assert.strictEqual(d.used, est.used + 5000);
  const m = d.categories.find((c) => c.key === 'messages');
  assert.strictEqual(m.tokens, est.categories.find((c) => c.key === 'messages').tokens + 5000);
});

test('a reported size below the estimate scales every category to match', () => {
  const msgs = [{ role: 'user', content: 'hi', _id: '1' }, { role: 'assistant', content: 'yo', _id: '2' }];
  const d = agentWith(msgs, { contextTokens: 1000 }).contextBreakdown();
  assert.ok(Math.abs(d.used - 1000) <= 12, `used ${d.used}`);
  assert.strictEqual(d.exact, true);
});
