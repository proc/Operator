'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { unifiedDiff } = require('../src/main/diff');
const { isReadOnlyCommand, decide } = require('../src/main/permissions');
const { applyEdit } = require('../src/main/tools/fs');
const { SSEParser, StreamAccumulator } = require('../src/main/llm');
const { toApi, parseArgs } = require('../src/main/agent');
const { globToRegex } = require('../src/main/tools/search');

test('unified diff', () => {
  const d = unifiedDiff('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n');
  assert.strictEqual(d.added, 2);
  assert.strictEqual(d.removed, 1);
  assert.match(d.text, /-b\n\+B/);
  assert.strictEqual(unifiedDiff('x', 'x').text, '');
  const big = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  const d2 = unifiedDiff(big, big.replace('line 10', 'X').replace('line 90', 'Y'));
  assert.strictEqual((d2.text.match(/@@/g) || []).length, 4); // two hunks
});

test('read-only command classifier', () => {
  for (const c of ['ls -la', 'git status', 'git diff HEAD~1 | head -50', 'rg foo src && wc -l x', 'find . -name "*.js"', 'cat a.txt'])
    assert.ok(isReadOnlyCommand(c), c);
  for (const c of ['rm -rf x', 'git push', 'echo hi > f', 'find . -delete', 'ls; rm x', 'cat $(whoami)', 'sed -i s/a/b/ f', 'npm test', 'git branch -D x'])
    assert.ok(!isReadOnlyCommand(c), c);
});

test('permission decisions', () => {
  const edit = { name: 'edit_file', kind: 'edit' };
  assert.strictEqual(decide({ mode: 'default', tool: edit, args: { path: 'a' }, cwd: '/w' }), 'ask');
  assert.strictEqual(decide({ mode: 'acceptEdits', tool: edit, args: { path: 'a' }, cwd: '/w' }), 'allow');
  assert.strictEqual(decide({ mode: 'acceptEdits', tool: edit, args: { path: '/etc/x' }, cwd: '/w' }), 'ask');
  assert.strictEqual(decide({ mode: 'plan', tool: edit, args: { path: 'a' }, cwd: '/w' }), 'deny');
  assert.strictEqual(decide({ mode: 'default', tool: { name: 'bash', kind: 'exec' }, args: { command: 'npm test -- x' }, cwd: '/w', sessionRules: [{ tool: 'bash', prefix: 'npm test' }] }), 'allow');
  assert.strictEqual(decide({ mode: 'default', tool: { name: 'bash', kind: 'exec' }, args: { command: 'npm testx' }, cwd: '/w', sessionRules: [{ tool: 'bash', prefix: 'npm test' }] }), 'ask');
});

test('applyEdit', () => {
  assert.strictEqual(applyEdit('foo bar foo', 'bar', 'baz').text, 'foo baz foo');
  assert.throws(() => applyEdit('foo foo', 'foo', 'x'), /occurs 2 times/);
  assert.strictEqual(applyEdit('foo foo', 'foo', 'x', true).text, 'x x');
  assert.throws(() => applyEdit('abc', 'zzz', 'x'), /not found/);
  assert.strictEqual(applyEdit('a\r\nb\r\n', 'a\nb', 'c\nd').text, 'c\r\nd\r\n');
  assert.strictEqual(applyEdit('x $& y', 'x', '$&$1').text, '$&$1 $& y');
});

test('SSE parser + accumulator', () => {
  const acc = new StreamAccumulator();
  const texts = [];
  const p = new SSEParser((d) => { if (d !== '[DONE]') acc.apply(JSON.parse(d), { onText: (t) => texts.push(t) }); });
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"}}]}\r\n\r\n: keepalive\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"x\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
  ];
  const all = chunks.join('');
  for (let i = 0; i < all.length; i += 13) p.feed(all.slice(i, i + 13));
  p.end();
  const r = acc.result();
  assert.strictEqual(r.content, 'Hello');
  assert.strictEqual(r.toolCalls[0].function.name, 'read_file');
  assert.deepStrictEqual(JSON.parse(r.toolCalls[0].function.arguments), { path: 'x' });
  assert.strictEqual(r.finishReason, 'tool_calls');
});

test('toApi repairs missing tool results and strips private fields', () => {
  const out = toApi([
    { role: 'user', content: 'hi', _id: 1 },
    { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'x', arguments: '{}' } }, { id: 'b', type: 'function', function: { name: 'y', arguments: '{}' } }], _reasoning: 'r' },
    { role: 'tool', tool_call_id: 'a', content: 'ok', _image: 'data:image/png;base64,AA' },
    { role: 'user', content: 'notice', _ui: 'info' },
    { role: 'user', content: 'next' },
  ]);
  assert.deepStrictEqual(out.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user', 'user']);
  assert.strictEqual(out[3].tool_call_id, 'b');
  assert.ok(!('_reasoning' in out[1]));
  assert.strictEqual(out[4].content[1].type, 'image_url');
});

test('parseArgs repair', () => {
  assert.deepStrictEqual(parseArgs('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepStrictEqual(parseArgs(''), {});
  assert.throws(() => parseArgs('{nope'));
});

test('globToRegex', () => {
  assert.ok(globToRegex('**/*.js').test('a/b/c.js'));
  assert.ok(globToRegex('**/*.js').test('c.js'));
  assert.ok(globToRegex('src/*.{ts,tsx}').test('src/a.tsx'));
  assert.ok(!globToRegex('src/*.ts').test('src/x/a.ts'));
});

test('applyReasoning maps thinking levels per provider style', () => {
  const { applyReasoning } = require('../src/main/llm');
  const b = (provider, effort, extra = {}) => { const body = { ...extra }; applyReasoning(body, provider, effort); return body; };
  const oai = { baseURL: 'https://api.openai.com/v1' };
  assert.deepStrictEqual(b(oai, 'default'), {});
  assert.deepStrictEqual(b(oai, 'high'), { reasoning_effort: 'high' });
  assert.deepStrictEqual(b(oai, 'off'), { reasoning_effort: 'none' });
  const or = { baseURL: 'https://openrouter.ai/api/v1' };
  assert.deepStrictEqual(b(or, 'off'), { reasoning: { enabled: false } });
  assert.deepStrictEqual(b(or, 'medium'), { reasoning: { effort: 'medium' } });
  const ant = { baseURL: 'https://api.anthropic.com/v1' };
  assert.deepStrictEqual(b(ant, 'high', { max_tokens: 16000 }).thinking, { type: 'enabled', budget_tokens: 14976 });
  assert.deepStrictEqual(b(ant, 'off').thinking, { type: 'disabled' });
  assert.deepStrictEqual(b({ baseURL: 'http://x', reasoningStyle: 'chat_template_kwargs' }, 'off'), { chat_template_kwargs: { enable_thinking: false } });
  assert.deepStrictEqual(b({ baseURL: 'http://x', reasoningStyle: 'none' }, 'high'), {});
});

test('streamChat retries without thinking control when rejected', async () => {
  const { streamChat } = require('../src/main/llm');
  const { startMock } = require('./mock-server');
  const mock = await startMock((req) => (req.reasoning_effort ? { status: 400, error: 'Unrecognized request argument: reasoning_effort' } : { content: 'ok' }));
  const r = await streamChat({ provider: { baseURL: mock.url }, model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'off' });
  assert.strictEqual(r.content, 'ok');
  assert.strictEqual(mock.requests.length, 2);
  mock.server.close();
});

test('a blocked local-network connection on macOS explains the Local Network setting', () => {
  const { localNetworkBlocked } = require('../src/main/llm');
  const unreachable = { cause: { code: 'EHOSTUNREACH', message: 'connect EHOSTUNREACH 10.161.1.101:8888' } };
  const expect = process.platform === 'darwin';
  for (const url of ['http://10.161.1.101:8888/v1', 'http://192.168.1.20:1234/v1', 'http://172.20.0.5/v1', 'http://studio.local:11434/v1']) {
    assert.strictEqual(localNetworkBlocked(unreachable, url), expect, url);
  }
  assert.strictEqual(localNetworkBlocked(unreachable, 'https://api.openai.com/v1'), false);
  assert.strictEqual(localNetworkBlocked({ cause: { code: 'ECONNREFUSED' } }, 'http://10.0.0.1/v1'), false);
});

test('local network targets: private, link-local and .local hosts, not loopback or the internet', async () => {
  const { lanTarget, probe, looksBlocked } = require('../src/main/localnet');
  assert.deepStrictEqual(lanTarget('http://10.161.1.101:8888/v1'), { host: '10.161.1.101', port: 8888, label: '10.161.1.101:8888' });
  assert.strictEqual(lanTarget('https://studio.local/v1').port, 443);
  assert.ok(lanTarget('http://172.31.0.2/v1') && lanTarget('http://192.168.0.9:1234') && lanTarget('http://[fd12:3456::1]:8080'));
  for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:1234', 'https://api.openai.com/v1', 'http://172.32.0.1', 'not a url']) assert.strictEqual(lanTarget(url), null, url);
  assert.strictEqual(await probe('http://127.0.0.1:1'), 'not-lan');
  assert.strictEqual(looksBlocked({ cause: { code: 'EHOSTUNREACH' } }, 'http://localhost:1'), false);
});
