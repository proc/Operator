'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const models = require('../src/main/models');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');

test('context window: endpoint metadata, known table, override, fallback', async () => {
  const mock = await startMock(() => ({ content: 'x' }));
  const p = { id: 'p1', baseURL: mock.url };
  assert.deepStrictEqual(await models.resolveContextWindow(p, 'mock-model'), { contextWindow: 32768, source: 'endpoint' });
  assert.deepStrictEqual(await models.resolveContextWindow(p, 'gpt-4.1-mini'), { contextWindow: 1047576, source: 'known' });
  assert.strictEqual((await models.resolveContextWindow(p, 'mock-large')).contextWindow, null);
  assert.deepStrictEqual(await models.resolveContextWindow({ ...p, contextWindowOverride: 5000 }, 'mock-model'), { contextWindow: 5000, source: 'override' });
  mock.server.close();
});

test('context window: ollama native api', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/show') { res.end(JSON.stringify({ model_info: { 'qwen3.context_length': 40960 }, parameters: 'num_ctx 16384\ntemperature 0.6' })); return; }
    res.end(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const p = { id: 'ol', name: 'Ollama', baseURL: `http://127.0.0.1:${server.address().port}/v1` };
  const r = await models.resolveContextWindow(p, 'qwen3:8b');
  server.close();
  assert.deepStrictEqual(r, { contextWindow: 16384, source: 'ollama' }); // num_ctx wins over model max

});

test('overflow detection and parsing', () => {
  assert.ok(models.isContextOverflow("This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."));
  assert.strictEqual(models.parseOverflow("This model's maximum context length is 8192 tokens."), 8192);
  assert.ok(models.isContextOverflow('prompt is too long: 210000 tokens > 200000 maximum'));
  assert.ok(!models.isContextOverflow('max_tokens is too large: 32000. This model supports at most 16384 completion tokens'));
  assert.ok(!models.isContextOverflow('Invalid API key'));
});

test('agent recovers from context overflow by compacting and retrying', async () => {
  let n = 0;
  const mock = await startMock((req) => {
    n++;
    if (n === 1) return { status: 400, error: "This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens." };
    if (!req.tools) return { content: 'SUMMARY' };
    return { content: 'recovered' };
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const session = { id: 's', cwd, messages: [], mode: 'bypass', model: 'mock-large' };
  const events = [];
  const agent = new Agent({ session, getConfig: () => ({ providers: [{ id: 'm2', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }), emit: (t, p) => events.push({ t, ...p }), requestPermission: async () => ({ decision: 'allow' }) });
  agent.send('hello');
  while (agent.running) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(session.messages.filter((m) => m.role === 'assistant').at(-1).content, 'recovered');
  assert.strictEqual(session.contextWindow, 4096);
  assert.strictEqual(session.contextSource, 'learned');
  assert.ok(session.messages.some((m) => m._summary));
  mock.server.close();
});
