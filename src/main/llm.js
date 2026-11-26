'use strict';
// OpenAI-compatible chat completions client with streaming, tool-call
// accumulation, reasoning deltas, retries and usage reporting.

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

class LLMError extends Error {
  constructor(message, { status, body, retryable } = {}) {
    super(message);
    this.name = 'LLMError';
    this.status = status;
    this.body = body;
    this.retryable = !!retryable;
  }
}

function joinUrl(base, path) {
  return String(base || '').replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}

function buildHeaders(provider) {
  const h = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (provider.apiKey) h.Authorization = `Bearer ${provider.apiKey}`;
  for (const [k, v] of Object.entries(provider.headers || {})) if (k && v != null) h[k] = String(v);
  return h;
}

/** Incremental SSE parser. Feed text chunks, receive `data:` payloads. */
class SSEParser {
  constructor(onData) {
    this.buf = '';
    this.data = [];
    this.onData = onData;
  }
  feed(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) !== -1) {
      let line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this._line(line);
    }
  }
  end() {
    if (this.buf) this._line(this.buf);
    this.buf = '';
    this._dispatch();
  }
  _line(line) {
    if (line === '') return this._dispatch();
    if (line.startsWith(':')) return; // comment / keepalive
    const c = line.indexOf(':');
    const field = c === -1 ? line : line.slice(0, c);
    let value = c === -1 ? '' : line.slice(c + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
  }
  _dispatch() {
    if (!this.data.length) return;
    const payload = this.data.join('\n');
    this.data = [];
    this.onData(payload);
  }
}

/** Accumulates streamed deltas into a final assistant message. */
class StreamAccumulator {
  constructor() {
    this.content = '';
    this.reasoning = '';
    this.toolCalls = []; // by index
    this.finishReason = null;
    this.usage = null;
    this.model = null;
  }
  apply(chunk, cb) {
    if (chunk.model) this.model = chunk.model;
    if (chunk.usage) this.usage = chunk.usage;
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) return;
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    const d = choice.delta || choice.message || {};
    const r = d.reasoning_content ?? d.reasoning ?? (d.reasoning_details && d.reasoning_details.map((x) => x.text || '').join(''));
    if (r) {
      this.reasoning += r;
      cb.onReasoning && cb.onReasoning(r);
    }
    if (typeof d.content === 'string' && d.content) {
      this.content += d.content;
      cb.onText && cb.onText(d.content);
    }
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const i = tc.index ?? this.toolCalls.length;
        let cur = this.toolCalls[i];
        if (!cur) {
          cur = this.toolCalls[i] = { id: tc.id || '', type: 'function', function: { name: '', arguments: '' } };
          cb.onToolCallStart && cb.onToolCallStart(i, cur);
        }
        if (tc.id) cur.id = tc.id;
        if (tc.function) {
          if (tc.function.name) cur.function.name += tc.function.name;
          if (tc.function.arguments) {
            cur.function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
          }
        }
        cb.onToolCallDelta && cb.onToolCallDelta(i, cur);
      }
    }
  }
  result() {
    const toolCalls = this.toolCalls.filter(Boolean).map((tc, i) => ({
      ...tc,
      id: tc.id || `call_${Date.now().toString(36)}_${i}`,
    }));
    return {
      content: this.content,
      reasoning: this.reasoning,
      toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      model: this.model,
    };
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason || new Error('aborted')); }, { once: true });
  });

/**
 * Stream a chat completion.
 * @param {object} opts { provider, model, messages, tools, temperature, maxTokens, reasoningEffort, signal }
 * @param {object} cb { onText, onReasoning, onToolCallStart, onToolCallDelta, onRetry }
 */
const THINKING_BUDGET = { minimal: 1024, low: 4096, medium: 12000, high: 32000 };

/** How a provider expects thinking controls. Overridable per provider. */
function reasoningStyle(provider) {
  if (provider.reasoningStyle && provider.reasoningStyle !== 'auto') return provider.reasoningStyle;
  const u = String(provider.baseURL || '');
  if (/openrouter\.ai/.test(u)) return 'openrouter';
  if (/anthropic\.com|bigmodel\.cn|z\.ai|moonshot/.test(u)) return 'thinking';
  return 'reasoning_effort';
}

/**
 * Apply a thinking level to a request body.
 * effort: 'default' | 'off' | 'minimal' | 'low' | 'medium' | 'high'
 */
function applyReasoning(body, provider, effort) {
  if (!effort || effort === 'default') return;
  const off = effort === 'off' || effort === 'none';
  switch (reasoningStyle(provider)) {
    case 'none': return;
    case 'openrouter': body.reasoning = off ? { enabled: false } : { effort: effort === 'minimal' ? 'low' : effort }; return;
    case 'chat_template_kwargs': body.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), enable_thinking: !off }; return;
    case 'thinking': {
      let budget = THINKING_BUDGET[effort] || 12000;
      const max = Number(body.max_tokens || body.max_completion_tokens);
      if (max) budget = Math.max(1024, Math.min(budget, max - 1024));
      body.thinking = off ? { type: 'disabled' } : { type: 'enabled', budget_tokens: budget };
      return;
    }
    default: body.reasoning_effort = off ? 'none' : effort;
  }
}

async function streamChat(opts, cb = {}) {
  const { provider, signal } = opts;
  // Claude through the Anthropic API uses its native Messages API (see anthropic.js).
  if (provider?.type === 'anthropic') return require('./anthropic').streamAnthropic(opts, cb);
  let useStreamOptions = provider.streamUsage !== false;
  let useReasoning = true;
  let attempt = 0;
  const maxAttempts = provider.maxRetries ?? 4;
  for (;;) {
    attempt++;
    try {
      return await streamOnce(useReasoning ? opts : { ...opts, reasoningEffort: undefined }, cb, useStreamOptions);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof LLMError && err.status === 400 && useStreamOptions && /stream_options|include_usage/i.test(err.body || '')) {
        useStreamOptions = false;
        continue;
      }
      if (err instanceof LLMError && err.status === 400 && useReasoning && opts.reasoningEffort && opts.reasoningEffort !== 'default' && /reasoning|thinking|chat_template|enable_thinking/i.test(err.body || '')) {
        // Endpoint rejected the thinking control: retry without it.
        useReasoning = false;
        cb.onRetry && cb.onRetry({ attempt, delay: 0, error: 'Thinking level not supported by this endpoint; retrying without it' });
        continue;
      }
      const retryable = err instanceof LLMError ? err.retryable : err.name !== 'AbortError';
      if (!retryable || attempt >= maxAttempts) throw err;
      const delay = Math.min(30000, 1000 * 2 ** (attempt - 1)) + Math.random() * 500;
      cb.onRetry && cb.onRetry({ attempt, delay, error: err.message });
      await sleep(delay, signal);
    }
  }
}

async function streamOnce(opts, cb, useStreamOptions) {
  const { provider, model, messages, tools, temperature, maxTokens, reasoningEffort, signal, extraBody } = opts;
  const body = { model, messages, stream: true };
  if (useStreamOptions) body.stream_options = { include_usage: true };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
    if (provider.parallelToolCalls !== false) body.parallel_tool_calls = true;
  }
  if (temperature != null && temperature !== '') body.temperature = Number(temperature);
  if (maxTokens) body[provider.maxTokensParam || 'max_tokens'] = Number(maxTokens);
  applyReasoning(body, provider, reasoningEffort);
  if (extraBody) Object.assign(body, extraBody);

  let res;
  try {
    res = await fetch(joinUrl(provider.baseURL, 'chat/completions'), {
      method: 'POST',
      headers: buildHeaders(provider),
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    const blocked = localNetworkBlocked(e, provider.baseURL);
    throw new LLMError(`Network error: ${e.cause?.message || e.message}${blocked ? LOCAL_NETWORK_HINT : ''}`, { retryable: !blocked });
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = text;
    try { const j = JSON.parse(text); msg = j.error?.message || j.message || text; } catch {}
    throw new LLMError(`HTTP ${res.status}: ${String(msg).slice(0, 800)}`, { status: res.status, body: text, retryable: RETRYABLE.has(res.status) });
  }

  const acc = new StreamAccumulator();
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.includes('event-stream')) {
    // Non-streaming fallback (some servers ignore stream:true)
    const j = await res.json();
    if (j.error) throw new LLMError(j.error.message || JSON.stringify(j.error), { retryable: false });
    acc.apply({ ...j, choices: (j.choices || []).map((c) => ({ ...c, delta: c.message })) }, cb);
    return acc.result();
  }

  let streamError = null;
  const parser = new SSEParser((payload) => {
    if (payload === '[DONE]') return;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { return; }
    if (chunk.error) {
      streamError = new LLMError(chunk.error.message || JSON.stringify(chunk.error), { retryable: !!chunk.error.retryable });
      return;
    }
    acc.apply(chunk, cb);
  });
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.feed(decoder.decode(value, { stream: true }));
      if (streamError) throw streamError;
    }
    parser.feed(decoder.decode());
    parser.end();
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (streamError) throw streamError;
  return acc.result();
}

/** Non-streaming helper used for compaction/titles. */
// macOS asks before an app talks to devices on the local network (Privacy & Security → Local
// Network). Until it's allowed, connections to LAN addresses fail with "host unreachable".
const LOCAL_NETWORK_HINT = '. macOS may be blocking Operator from your local network: turn on Operator in System Settings → Privacy & Security → Local Network, then try again.';
function localNetworkBlocked(e, baseURL) { return require('./localnet').looksBlocked(e, baseURL); }

async function complete(opts) {
  // Background calls (titles, recaps, summaries): keep Claude's thinking light.
  const extra = opts.provider?.type === 'anthropic' && opts.reasoningEffort == null ? { reasoningEffort: 'minimal' } : {};
  const r = await streamChat({ ...opts, ...extra, tools: undefined });
  return r.content;
}

/** Speech-to-text via an OpenAI-compatible /audio/transcriptions endpoint (Whisper API). */
async function transcribe(provider, { audio, mime = 'audio/webm', model, language, prompt, signal }) {
  if (provider?.type === 'anthropic') throw new LLMError(`${provider.name || 'Claude'} doesn't offer speech-to-text. Use the built-in Whisper engine or another provider in Settings → Voice.`);
  const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : 'webm';
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mime }), `speech.${ext}`);
  form.append('model', model || 'whisper-1');
  form.append('response_format', 'json');
  if (language) form.append('language', language);
  if (prompt) form.append('prompt', prompt);
  const headers = {};
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  for (const [k, v] of Object.entries(provider.headers || {})) if (k && v != null && k.toLowerCase() !== 'content-type') headers[k] = String(v);
  let res;
  try {
    res = await fetch(joinUrl(provider.baseURL, 'audio/transcriptions'), { method: 'POST', headers, body: form, signal });
  } catch (e) {
    throw new LLMError(`Network error: ${e.cause?.message || e.message}${localNetworkBlocked(e, provider.baseURL) ? LOCAL_NETWORK_HINT : ''}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { const j = JSON.parse(text); msg = j.error?.message || j.message || text; } catch {}
    if (res.status === 404 || res.status === 405) msg = `${provider.name || provider.baseURL} doesn't support speech-to-text (/audio/transcriptions). Pick another provider in Settings → Voice.`;
    throw new LLMError(`Transcription failed (HTTP ${res.status}): ${String(msg).slice(0, 300)}`, { status: res.status });
  }
  try { const j = JSON.parse(text); return (j.text ?? '').trim(); } catch { return text.trim(); }
}

async function listModels(provider, signal) {
  if (provider?.type === 'anthropic') return (await require('./anthropic').listAnthropicModels(provider)).map((m) => m.id);
  const res = await fetch(joinUrl(provider.baseURL, 'models'), { headers: buildHeaders(provider), signal });
  if (!res.ok) throw new LLMError(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, { status: res.status });
  const j = await res.json();
  const list = Array.isArray(j) ? j : j.data || j.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).sort();
}

module.exports = { localNetworkBlocked, transcribe, applyReasoning, reasoningStyle, streamChat, complete, listModels, SSEParser, StreamAccumulator, LLMError };
