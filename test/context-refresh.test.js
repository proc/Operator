'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const models = require('../src/main/models');

// A fake LM Studio: the context window it reports changes when the model is "reloaded".
function fakeLmStudio() {
  const state = { ctx: 4096, hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits++;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'qwen' }, { id: 'llama' }] }));
    if (req.url.startsWith('/api/v0/models/')) return res.end(JSON.stringify({ id: decodeURIComponent(req.url.split('/').pop()), loaded_context_length: req.url.endsWith('llama') ? 8192 : state.ctx }));
    res.statusCode = 404; res.end('{}');
  });
  // Any free port: LM Studio is recognised by the provider's name, so it needn't be on 1234
  // (which a real LM Studio, or anything else, may already be using).
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, state }));
  });
}

test('a reloaded model gets its new context window on refresh, model list reload, or switching models', async (t) => {
  const { server, state } = await fakeLmStudio();
  t.after(() => server.close());
  const port = server.address().port;
  const provider = { id: `lm${port}`, name: 'LM Studio', baseURL: `http://127.0.0.1:${port}/v1` };
  models.clearCache();
  assert.deepStrictEqual(await models.resolveContextWindow(provider, 'qwen'), { contextWindow: 4096, source: 'lmstudio' });
  state.ctx = 32768; // reloaded in LM Studio with a bigger context
  // Cached for a moment...
  assert.strictEqual((await models.resolveContextWindow(provider, 'qwen')).contextWindow, 4096);
  // ...but a fresh lookup (model changed / refresh button) asks again.
  assert.strictEqual((await models.resolveContextWindow(provider, 'qwen', { fresh: true })).contextWindow, 32768);
  state.ctx = 16384;
  // Reloading the model list clears what's known for that provider.
  models.clearCache(provider.id);
  assert.strictEqual((await models.resolveContextWindow(provider, 'qwen')).contextWindow, 16384);
  assert.strictEqual((await models.resolveContextWindow(provider, 'llama')).contextWindow, 8192);
});

test('a limit learned from an overflow error survives a fresh lookup that finds nothing better', async () => {
  const provider = { id: 'remote', baseURL: 'http://127.0.0.1:9/v1' }; // nothing listening
  models.clearCache();
  models.learnFromError(provider, 'mystery-model', "This model's maximum context length is 12000 tokens");
  assert.deepStrictEqual(await models.resolveContextWindow(provider, 'mystery-model', { fresh: true }), { contextWindow: 12000, source: 'learned' });
});
