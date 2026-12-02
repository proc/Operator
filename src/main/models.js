'use strict';
// Automatic model metadata discovery: context window sizes.
// Order: user override -> learned from overflow errors -> provider /models
// metadata -> native Ollama / LM Studio APIs -> known-model table.

const cache = new Map(); // `${providerId}|${model}` -> { contextWindow, source, at }
// Local runtimes (Ollama, LM Studio) report the window the model is *loaded* with, which changes
// when it's reloaded with other settings, so their answers are only trusted briefly.
const LOCAL_TTL = 15e3;
const MISS_TTL = 5 * 60e3; // nothing found: try again after this, or when the user asks
const isLocalSource = (src) => src === 'ollama' || src === 'lmstudio';
const listCache = new Map(); // providerId -> { at, entries: Map(id -> raw) }

function headers(provider) {
  const h = { Accept: 'application/json' };
  if (provider.apiKey) h.Authorization = `Bearer ${provider.apiKey}`;
  for (const [k, v] of Object.entries(provider.headers || {})) if (k && v != null) h[k] = String(v);
  return h;
}

const base = (p) => String(p.baseURL || '').replace(/\/+$/, '');
const root = (p) => base(p).replace(/\/(v1|openai\/v1|api\/v1|v1beta\/openai)$/, '');

async function getJson(url, provider, opts = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), opts.timeout || 8000);
  try {
    const res = await fetch(url, { method: opts.body ? 'POST' : 'GET', headers: { ...headers(provider), ...(opts.body ? { 'Content-Type': 'application/json' } : {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; } finally { clearTimeout(t); }
}

/** Pull a context length out of an arbitrary /models entry. */
function contextFromEntry(m) {
  if (!m || typeof m !== 'object') return null;
  const cands = [
    // What the server will actually load it with comes before what the model supports.
    m.loaded_context_length, m.meta?.loaded_context_length, m.cranium?.loaded_context_length, m.cranium?.plan?.ctx, m.context_length, m.context_window, m.max_context_length, m.max_model_len,
    m.max_input_tokens, m.input_token_limit, m.inputTokenLimit, m.context_size, m.max_tokens_context,
    m.top_provider?.context_length, m.metadata?.context_length, m.limits?.max_context_tokens,
    m.capabilities?.limits?.max_context_window_tokens, m.meta?.context_length, m.meta?.n_ctx,
    m.cranium?.context_length, m.details?.context_length, m.n_ctx, m.max_seq_len, m.max_sequence_length,
    m.meta?.n_ctx_train,
  ];
  for (const c of cands) { const n = Number(c); if (Number.isFinite(n) && n >= 1024) return n; }
  return null;
}

/** The entry says what the model is loaded with right now (not just what it supports): that changes when it's reloaded. */
const hasLoadedSize = (m) => !!m && typeof m === 'object' && [m.loaded_context_length, m.meta?.loaded_context_length, m.cranium?.loaded_context_length, m.cranium?.plan?.ctx].some((v) => Number(v) >= 1024);

const isLocal = (provider) => /localhost|127\.0\.0\.1|\[::1\]|:11434|:1234|ollama|lmstudio|lm-studio/i.test(`${provider.baseURL || ''} ${provider.name || ''}`);

async function modelEntries(provider) {
  const hit = listCache.get(provider.id);
  if (hit && Date.now() - hit.at < (isLocal(provider) || hit.dynamic ? LOCAL_TTL : 10 * 60e3)) return hit.entries;
  let list;
  if (provider.type === 'anthropic') {
    // Models API: max_input_tokens is the context window.
    try { list = await require('./anthropic').listAnthropicModels(provider); } catch { list = []; }
  } else {
    const j = await getJson(`${base(provider)}/models`, provider);
    list = Array.isArray(j) ? j : j?.data || j?.models || [];
  }
  const entries = new Map();
  for (const m of list) { const id = typeof m === 'string' ? m : m.id || m.name; if (id) entries.set(id, m); }
  listCache.set(provider.id, { at: Date.now(), entries, dynamic: list.some(hasLoadedSize) });
  return entries;
}

async function fromOllama(provider, model) {
  const j = await getJson(`${root(provider)}/api/show`, provider, { body: { model } });
  if (!j) return null;
  // Effective runtime window is num_ctx when configured on the model.
  const numCtx = String(j.parameters || '').match(/num_ctx\s+(\d+)/);
  if (numCtx) return Number(numCtx[1]);
  for (const [k, v] of Object.entries(j.model_info || {})) if (k.endsWith('.context_length') && Number(v) > 0) return Number(v);
  return null;
}

/** OpenAI-style GET /models/{id}: some servers only put details on the single-model answer. */
async function fromModelEntry(provider, model) {
  const j = await getJson(`${base(provider)}/models/${model.split('/').map(encodeURIComponent).join('/')}`, provider, { timeout: 5000 });
  const e = j?.data && !Array.isArray(j.data) ? j.data : j;
  const n = contextFromEntry(e);
  return n && hasLoadedSize(e) ? { n, dynamic: true } : n;
}

/** Ollama-compatible POST /api/show on any server (Ollama itself, and gateways that copy its API). */
async function fromShow(provider, model) {
  const j = await getJson(`${root(provider)}/api/show`, provider, { body: { model }, timeout: 5000 });
  if (!j || typeof j !== 'object') return null;
  const numCtx = String(j.parameters || '').match(/num_ctx\s+(\d+)/);
  if (numCtx) return Number(numCtx[1]);
  const n = contextFromEntry(j);
  if (n) return hasLoadedSize(j) ? { n, dynamic: true } : n;
  for (const [k, v] of Object.entries(j.model_info || {})) if (k.endsWith('.context_length') && Number(v) > 0) return Number(v);
  return null;
}

async function fromLmStudio(provider, model) {
  const j = await getJson(`${root(provider)}/api/v0/models/${encodeURIComponent(model)}`, provider);
  return contextFromEntry(j);
}

// Best-effort table for providers whose /models has no metadata (e.g. OpenAI).
const KNOWN = [
  [/gpt-4\.1/, 1047576], [/gpt-5/, 400000], [/codex/, 400000], [/\bo[134](-|$)/, 200000], [/gpt-4o|gpt-4-turbo|chatgpt-4o/, 128000],
  [/gpt-4-32k/, 32768], [/gpt-4(?!\.|o|-turbo)/, 8192], [/gpt-3\.5/, 16385], [/gpt-oss/, 131072],
  [/claude/, 200000],
  [/gemini-(1\.5|2|3)/, 1048576], [/gemini/, 32768],
  [/deepseek/, 128000],
  [/qwen3-coder/, 262144], [/qwen3/, 131072], [/qwen2\.5-coder/, 131072], [/qwen/, 32768],
  [/llama-?4/, 1048576], [/llama-?3\.[123]/, 131072], [/llama-?3/, 8192],
  [/codestral/, 256000], [/devstral|mistral-(large|medium)|magistral/, 128000], [/mistral|mixtral/, 32768],
  [/grok-(4|code)/, 256000], [/grok/, 131072],
  [/kimi-k2-(0905|thinking)|kimi-k2\.5/, 262144], [/kimi|moonshot/, 131072],
  [/glm-4\.[56]/, 200000], [/glm/, 128000],
  [/minimax/, 1000000], [/command-a/, 256000], [/command-r/, 128000], [/phi-4/, 16384], [/gemma-?3/, 131072],
];

function fromTable(model) {
  const m = String(model).toLowerCase();
  for (const [re, n] of KNOWN) if (re.test(m)) return n;
  return null;
}

/**
 * Resolve the context window for a provider/model.
 * @returns {Promise<{contextWindow:number|null, source:string}>}
 */
async function resolveContextWindow(provider, model, { fresh = false } = {}) {
  if (!provider || !model) return { contextWindow: null, source: 'unknown' };
  const own = Number(provider.contextWindows?.[model]);
  if (own > 0) return { contextWindow: own, source: 'override' };
  const override = Number(provider.contextWindowOverride);
  if (override > 0) return { contextWindow: override, source: 'override' };
  // A limit the server enforced (from its "too long" error) beats any size it advertises.
  const learnedSaved = Number(provider.learnedContextWindows?.[model]);
  if (learnedSaved > 0) return { contextWindow: learnedSaved, source: 'learned' };
  const key = `${provider.id}|${model}`;
  const hit = cache.get(key);
  if (fresh) listCache.delete(provider.id);
  else if (hit?.miss && Date.now() - hit.at < MISS_TTL) return { contextWindow: null, source: 'unknown' };
  else if (hit && !hit.miss && !(hit.local && Date.now() - hit.at > LOCAL_TTL)) return { contextWindow: hit.contextWindow, source: hit.source };
  let n = null, source = 'unknown';
  const entries = await modelEntries(provider);
  let dynamic = false; // a loaded size: re-checked like a local runtime's
  n = contextFromEntry(entries.get(model));
  if (n) { source = 'endpoint'; dynamic = hasLoadedSize(entries.get(model)); }
  const url = base(provider);
  if (!n && (/:11434|ollama/i.test(url) || /ollama/i.test(provider.name || ''))) { n = await fromOllama(provider, model); if (n) source = 'ollama'; }
  if (!n && (/:1234|lmstudio|lm-studio/i.test(url) || /lm ?studio/i.test(provider.name || ''))) { n = await fromLmStudio(provider, model); if (n) source = 'lmstudio'; }
  if (!n && provider.type !== 'anthropic') {
    n = await fromModelEntry(provider, model) || await fromShow(provider, model);
    if (n?.dynamic) { dynamic = true; n = n.n; }
    if (n) source = 'endpoint';
  }
  // A limit learned from an overflow error outranks the guess from the table.
  if (!n && hit?.source === 'learned') return { contextWindow: hit.contextWindow, source: 'learned' };
  if (!n) { n = fromTable(model); if (n) source = 'known'; }
  const r = { contextWindow: n, source };
  if (n) cache.set(key, { ...r, at: Date.now(), local: isLocalSource(source) || (source === 'endpoint' && (dynamic || isLocal(provider))) });
  else cache.set(key, { contextWindow: null, source: 'unknown', at: Date.now(), miss: true }); // don't ask again every turn
  return r;
}

/** Record a limit learned from a context-overflow error message. */
function learnFromError(provider, model, message) {
  const n = parseOverflow(message);
  if (!n) return null;
  const key = `${provider.id}|${model}`;
  const r = { contextWindow: n, source: 'learned' };
  cache.set(key, { ...r, at: Date.now(), local: false });
  return r;
}

function isContextOverflow(message) {
  const s = String(message || '');
  if (/max_tokens|max_completion_tokens|max_output|output tokens/i.test(s) && !/context/i.test(s)) return false;
  return /context.{0,20}(length|window|limit|size)|maximum context|prompt is too long|prompt.{0,30}too many tokens|input.{0,20}(too long|too many tokens)|exceeds?.{0,30}context|reduce the length of the (messages|prompt)/i.test(s);
}

function parseOverflow(message) {
  const s = String(message || '');
  const pats = [
    // llama.cpp: "request (9000 tokens) exceeds the available context size (8192 tokens)", or its JSON "n_ctx": 8192
    /available context size \((\d+) tokens?\)/i, /"?n_ctx"?\s*[:=]\s*(\d+)/i,
    // LM Studio: "...the model is loaded with context length of only 4096 tokens"
    /context length of (?:only )?(\d+)/i, /loaded with (?:a )?context (?:length|size|window) of (\d+)/i,
    /maximum context length is (\d+)/i, /context (?:length|window|size|limit) (?:is|of) (\d+)/i,
    /(\d+) tokens? (?:context|limit|maximum)/i, /max(?:imum)?[_ ]?(?:context|model)[_ ]?(?:length|len)[^\d]{0,10}(\d{4,})/i,
  ];
  for (const p of pats) { const m = s.match(p); if (m && Number(m[1]) >= 1024) return Number(m[1]); }
  return null;
}

/** True when the size on record is what the server has the model loaded with, which can change under us. */
function isDynamic(provider, model) {
  return !!cache.get(`${provider?.id}|${model}`)?.local;
}

/** Forget what's known about a provider's models (its model list was reloaded, or its settings changed). */
function clearCache(providerId) {
  for (const k of [...cache.keys()]) if (!providerId || k.startsWith(providerId + '|')) cache.delete(k);
  if (providerId) listCache.delete(providerId); else listCache.clear();
}

module.exports = { resolveContextWindow, learnFromError, isContextOverflow, parseOverflow, contextFromEntry, fromTable, clearCache, isDynamic };
