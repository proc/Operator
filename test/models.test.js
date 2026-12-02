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

test('context window: gateway fields, single-model lookup, /api/show on any server, per-model setting', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method + ' ' + req.url);
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: '@omlx/Inkling-2-Mini', meta: { context_length: 65536 } }, { id: 'lmstudio/a/b' }, { id: 'local:q4' }] }));
    if (req.url === '/v1/models/lmstudio/a/b') return res.end(JSON.stringify({ id: 'lmstudio/a/b', meta: { context_length: 40000 } }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ cranium: { context_length: 262144, plan: { ctx: 32768 } } }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const p = { id: 'gw', name: 'Cranium', baseURL: `http://127.0.0.1:${server.address().port}/v1` };
  assert.deepStrictEqual(await models.resolveContextWindow(p, '@omlx/Inkling-2-Mini'), { contextWindow: 65536, source: 'endpoint' });
  assert.deepStrictEqual(await models.resolveContextWindow(p, 'lmstudio/a/b'), { contextWindow: 40000, source: 'endpoint' });
  assert.deepStrictEqual(await models.resolveContextWindow(p, 'local:q4'), { contextWindow: 32768, source: 'endpoint' }); // the size it loads with
  assert.deepStrictEqual(await models.resolveContextWindow({ ...p, contextWindows: { 'local:q4': 8192 } }, 'local:q4'), { contextWindow: 8192, source: 'override' });
  // A limit the server enforced beats what it advertises; a size set by hand beats both.
  assert.deepStrictEqual(await models.resolveContextWindow({ ...p, learnedContextWindows: { '@omlx/Inkling-2-Mini': 16384 } }, '@omlx/Inkling-2-Mini', { fresh: true }), { contextWindow: 16384, source: 'learned' });
  assert.strictEqual((await models.resolveContextWindow({ ...p, learnedContextWindows: { 'local:q4': 16384 }, contextWindows: { 'local:q4': 4096 } }, 'local:q4')).contextWindow, 4096);
  server.close();
});

test('overflow detection and parsing', () => {
  for (const [msg, n] of [
    ['request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it', 8192],
    ['{"error":{"code":400,"message":"the request exceeds the available context size","type":"exceed_context_size_error","n_prompt_tokens":9000,"n_ctx":8192}}', 8192],
    ['Trying to keep the first 5000 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough.', 4096],
  ]) { assert.ok(models.isContextOverflow(msg), msg); assert.strictEqual(models.parseOverflow(msg), n); }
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

test('a limit llama.cpp enforces is learned, saved, and wins over the advertised size next time', async () => {
  let n = 0;
  const mock = await startMock((req) => {
    n++;
    if (n === 1) return { status: 400, error: 'request (40000 tokens) exceeds the available context size (8192 tokens), try increasing it' };
    if (!req.tools) return { content: 'SUMMARY' };
    return { content: 'recovered' };
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const session = { id: 's2', cwd, messages: [], mode: 'bypass', model: 'mock-model' }; // the endpoint advertises 32768
  let cfg = { providers: [{ id: 'm3', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false };
  const saved = [];
  const agent = new Agent({ session, getConfig: () => cfg, emit: () => {}, requestPermission: async () => ({ decision: 'allow' }),
    onLearnedContext: (providerId, model, size) => { saved.push([providerId, model, size]); cfg = { ...cfg, providers: cfg.providers.map((p) => (p.id === providerId ? { ...p, learnedContextWindows: { [model]: size } } : p)) }; } });
  agent.send('hello');
  while (agent.running) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(saved, [['m3', 'mock-model', 8192]]);
  assert.strictEqual(session.contextWindow, 8192);
  models.clearCache(); // as after a restart
  assert.deepStrictEqual(await models.resolveContextWindow(cfg.providers[0], 'mock-model', { fresh: true }), { contextWindow: 8192, source: 'learned' });
  mock.server.close();
});

test('a saved learned limit is dropped when a larger request goes through', async () => {
  const mock = await startMock(() => ({ content: 'ok' })); // reports about 1000 prompt tokens; advertises 32768
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const session = { id: 's4', cwd, messages: [], mode: 'bypass', model: 'mock-model' };
  let cfg = { providers: [{ id: 'm4', baseURL: mock.url, learnedContextWindows: { 'mock-model': 900 } }], generateTitles: false, recap: false, promptSuggestions: false };
  const calls = [];
  const agent = new Agent({ session, getConfig: () => cfg, emit: () => {}, requestPermission: async () => ({ decision: 'allow' }),
    onLearnedContext: (providerId, model, size) => {
      calls.push([providerId, model, size]);
      cfg = { ...cfg, providers: cfg.providers.map((p) => { const l = { ...p.learnedContextWindows }; if (size) l[model] = size; else delete l[model]; return { ...p, learnedContextWindows: l }; }) };
    } });
  models.clearCache();
  await agent.resolveContextWindow();
  assert.strictEqual(session.contextSource, 'learned');
  assert.strictEqual(session.contextWindow, 900);
  agent.send('hello');
  while (agent.running) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(calls, [['m4', 'mock-model', null]]);
  assert.strictEqual(session.contextWindow, 32768);
  assert.strictEqual(session.contextSource, 'endpoint');
  // A learned limit the requests stay under is kept.
  cfg = { ...cfg, providers: [{ ...cfg.providers[0], learnedContextWindows: { 'mock-model': 8192 } }] };
  models.clearCache();
  await agent.resolveContextWindow();
  agent.send('again');
  while (agent.running) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(session.contextWindow, 8192);
  mock.server.close();
});

test('a "loaded with" size is re-checked: short-lived in the cache, and asked again after a reply', async () => {
  // A gateway that can only estimate the size until the model is loaded by the first request.
  let loaded = false, lists = 0;
  const http = require('http');
  const mock = await startMock(() => { loaded = true; return { content: 'ok' }; });
  const gw = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      lists++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-model', loaded_context_length: loaded ? 110592 : 41130, meta: { context_length: 262144 } }] }));
    }
    // Everything else goes to the mock model.
    const up = http.request(`${mock.url.replace(/\/v1$/, '')}${req.url}`, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  const provider = { id: 'gw1', name: 'Remote gateway', baseURL: `http://127.0.0.1:${gw.address().port}/v1` };
  models.clearCache();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const session = { id: 's5', cwd, messages: [], mode: 'bypass', model: 'mock-model' };
  const events = [];
  const agent = new Agent({ session, getConfig: () => ({ providers: [provider], generateTitles: false, recap: false, promptSuggestions: false }), emit: (t, p) => events.push([t, p]), requestPermission: async () => ({ decision: 'allow' }) });
  await agent.resolveContextWindow();
  assert.strictEqual(session.contextWindow, 41130);
  assert.strictEqual(models.isDynamic(provider, 'mock-model'), true);
  agent.send('hello');
  while (agent.running) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(session.contextWindow, 110592, 'asked again once the model was loaded');
  assert.strictEqual(session.contextSource, 'endpoint');
  assert.ok(events.some(([t, p]) => t === 'context' && p.contextWindow === 110592));
  assert.ok(lists >= 2);
  // A size that is only what the model supports is not treated as changing.
  assert.strictEqual(models.isDynamic({ id: 'nope' }, 'x'), false);
  gw.close(); mock.server.close();
});

test('a reported window smaller than a request that fit is not used as the limit', async () => {
  const mock = await startMock(() => ({ content: 'ok' })); // advertises 32768, reports about 1000 prompt tokens
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
  const session = { id: 's6', cwd, messages: [], mode: 'bypass', model: 'mock-model' };
  const agent = new Agent({ session, getConfig: () => ({ contextWindow: 64000, providers: [{ id: 'm6', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }), emit: () => {}, requestPermission: async () => ({ decision: 'allow' }) });
  models.clearCache();
  await agent.resolveContextWindow();
  agent.ctxWindow = 800; // as if the server said 800
  const real = models.resolveContextWindow;
  models.resolveContextWindow = async () => ({ contextWindow: 800, source: 'endpoint' });
  try {
    agent.send('hello');
    while (agent.running) await new Promise((r) => setTimeout(r, 10));
  } finally { models.resolveContextWindow = real; }
  assert.strictEqual(session.contextWindow, 64000);
  mock.server.close();
});
