'use strict';
// Claude via the Anthropic API (Messages API, official SDK). Operator's agent keeps its history
// in OpenAI chat shape; this module translates to and from the Messages API so the rest of the
// app (agent loop, tool repair, UI) works unchanged, and returns the raw content blocks so
// thinking blocks can be replayed exactly on later turns.
const SDK = require('@anthropic-ai/sdk');
// llm.js loads this module lazily, so requiring it here is safe.
const { LLMError } = require('./llm');

const Anthropic = SDK.default || SDK;

// Betas: tolerate history edits (drop affected thinking blocks instead of a 400), and server-side
// refusal fallbacks on the models that have them.
const BETA_BINDING = 'thinking-binding-controls-2026-08-01';
const BETA_FALLBACK = 'server-side-fallback-2026-07-01';

const MAX_TOKENS_DEFAULT = 64000;
const THINKING_BUDGET = { minimal: 1024, low: 4096, medium: 12000, high: 32000 };

function client(provider) {
  const base = String(provider.baseURL || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  if (provider.auth === 'anthropic-signin') {
    // "Sign in with Anthropic": the SDK loads the ant profile, refreshes its tokens and adds the OAuth beta header.
    return new Anthropic({
      profile: provider.profile || 'operator',
      baseURL: base || 'https://api.anthropic.com',
      maxRetries: provider.maxRetries ?? 3,
      defaultHeaders: provider.headers && Object.keys(provider.headers).length ? provider.headers : undefined,
    });
  }
  return new Anthropic({
    apiKey: provider.apiKey || undefined, // unset: env vars or an `ant auth login` profile
    // Always explicit: a provider configured for api.anthropic.com shouldn't follow ANTHROPIC_BASE_URL.
    baseURL: base || 'https://api.anthropic.com',
    maxRetries: provider.maxRetries ?? 3,
    defaultHeaders: provider.headers && Object.keys(provider.headers).length ? provider.headers : undefined,
  });
}

// ---------------------------------------------------------------- model capabilities

const bare = (model) => String(model || '').toLowerCase().replace(/^.*?(claude-)/, 'claude-').replace(/@.*$/, '');
/** Models before 4.6 use `budget_tokens` thinking instead of adaptive thinking. */
const legacyThinking = (m) => /^claude-3/.test(m) || /^claude-(opus|sonnet|haiku)-4(-[0-5])?(-\d{8})?$/.test(m);
/** Models where thinking can't be turned off (lower effort instead). */
const alwaysThinks = (m) => /^claude-(opus-5-5|fable|mythos)/.test(m);
/** Claude Sonnet 5.5 turns thinking off with `between_tools`. */
const betweenTools = (m) => /^claude-sonnet-5-5/.test(m);
const hasServerFallbacks = (m) => /^claude-(fable-5-[12]|mythos-5-[12]|opus-5-5|opus-5(?!-)|sonnet-5-5)/.test(m);

/** thinking / output_config for the model and Operator's thinking level. Returns { thinking, effort, betas }. */
function thinkingParams(model, level, maxTokens) {
  const m = bare(model);
  const lvl = level || 'default';
  if (legacyThinking(m)) {
    if (lvl === 'default' || lvl === 'off') return {};
    const budget = Math.min(THINKING_BUDGET[lvl] || 4096, Math.max(1024, maxTokens - 1024));
    return { thinking: { type: 'enabled', budget_tokens: budget } };
  }
  if (lvl === 'off') {
    if (alwaysThinks(m)) return { thinking: adaptive(), effort: 'low', betas: [BETA_BINDING] };
    if (betweenTools(m)) return { thinking: { type: 'between_tools' }, effort: 'medium' };
    return { thinking: { type: 'disabled' } };
  }
  const effort = { minimal: 'low', low: 'low', medium: 'medium', high: 'high' }[lvl];
  return { thinking: adaptive(), effort, betas: [BETA_BINDING] };
}
const adaptive = () => ({ type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } });

// ---------------------------------------------------------------- history translation

const asText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : '');

function imageBlock(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url || '');
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
  if (/^https?:/i.test(url || '')) return { type: 'image', source: { type: 'url', url } };
  return null;
}

function userBlocks(content) {
  if (typeof content === 'string') return content.trim() ? [{ type: 'text', text: content }] : [];
  const out = [];
  for (const p of content || []) {
    if (p.type === 'text' && p.text?.trim()) out.push({ type: 'text', text: p.text });
    else if (p.type === 'image_url') { const b = imageBlock(p.image_url?.url); if (b) out.push(b); }
  }
  return out;
}

const parseInput = (args) => { try { const v = JSON.parse(args || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
const ECHOABLE = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'fallback', 'server_tool_use', 'web_search_tool_result', 'web_fetch_tool_result']);

/**
 * The assistant turn as sent back to the API. Replays the raw blocks Claude returned (thinking
 * signatures included) when they still match the turn, applying the echo rule for fallbacks;
 * otherwise rebuilds text + tool_use blocks.
 */
function assistantBlocks(m) {
  const calls = m.tool_calls || [];
  const raw = m._anthropic?.content;
  if (Array.isArray(raw) && raw.length) {
    const lastFallback = raw.map((b) => b.type).lastIndexOf('fallback');
    const blocks = raw.filter((b, i) => ECHOABLE.has(b.type) && !(i < lastFallback && /^(thinking|redacted_thinking|tool_use|server_tool_use)$/.test(b.type)))
      .map((b) => ({ ...b }));
    const rawIds = new Set(blocks.filter((b) => b.type === 'tool_use').map((b) => b.id));
    if (calls.every((c) => rawIds.has(c.id)) && rawIds.size === calls.length) {
      // Keep tool_use in step with the calls Operator actually ran (repaired names/arguments).
      for (const b of blocks) {
        if (b.type !== 'tool_use') continue;
        const c = calls.find((x) => x.id === b.id);
        b.name = c.function.name;
        b.input = parseInput(c.function.arguments);
      }
      return blocks;
    }
  }
  const out = [];
  if (asText(m.content).trim()) out.push({ type: 'text', text: asText(m.content) });
  for (const c of calls) out.push({ type: 'tool_use', id: c.id, name: c.function.name, input: parseInput(c.function.arguments) });
  return out;
}

/** OpenAI-shaped messages (from toApi) -> { system, messages } for the Messages API. */
function toAnthropic(apiMessages) {
  let system = '';
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of apiMessages) {
    if (m.role === 'system') { const t = asText(m.content); if (t.trim()) system += (system ? '\n\n' : '') + t; continue; }
    if (m.role === 'user') push('user', userBlocks(m.content));
    else if (m.role === 'tool') push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: asText(m.content) || '(no output)' }]);
    else if (m.role === 'assistant') push('assistant', assistantBlocks(m));
  }
  if (!out.length || out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation continues)' }] });
  if (out[out.length - 1].role !== 'user') out.push({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });
  return { system, messages: out };
}

const toolsFor = (tools) => (tools || []).map((t) => {
  const f = t.function || t;
  return { name: f.name, description: f.description || '', input_schema: f.parameters || { type: 'object', properties: {} }, eager_input_streaming: true };
});

// ---------------------------------------------------------------- requests

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length', refusal: 'refusal', pause_turn: 'pause_turn' };

function toLLMError(err) {
  if (err instanceof LLMError) return err;
  if (err instanceof Anthropic.APIError) {
    const msg = err.error?.error?.message || err.message;
    const status = err.status;
    let hint = '';
    if (status === 401) hint = ' Check the API key in Settings → Providers, or sign in with Anthropic again.';
    if (status === 404 && /model/i.test(msg)) hint = ' Pick a model from the list in Settings → Providers.';
    // The SDK already retried rate limits, overloads and server errors.
    return new LLMError(`HTTP ${status}: ${msg}${hint}`, { status, body: JSON.stringify(err.error || {}), retryable: false });
  }
  if (/profile/i.test(err?.message || '') && /not (exist|found|configured)|missing|no such/i.test(err?.message || '')) {
    return new LLMError('You’re not signed in to Anthropic. Use Sign in with Anthropic in Settings → Providers.', { status: 401, retryable: false });
  }
  if (/api key|apiKey|authentication|credentials/i.test(err?.message || '')) {
    // Keep the SDK's explanation (e.g. an unreadable or expired credentials file): it says what to fix.
    const detail = String(err.message || '').replace(/sk-ant-\S+/g, '[redacted]').slice(0, 300);
    return new LLMError(`Couldn't use your Anthropic credentials: ${detail} Add an API key or sign in with Anthropic in Settings → Providers.`, { status: 401, retryable: false });
  }
  return new LLMError(err?.message || String(err), { retryable: !!err && err.name !== 'AbortError' });
}

/**
 * Streams one assistant turn. Same contract as llm.streamChat:
 * cb.onText / onReasoning / onToolCallStart / onToolCallDelta, returns
 * { content, reasoning, toolCalls, finishReason, usage, model, raw }.
 */
async function streamAnthropic(opts, cb = {}) {
  const { provider, model, messages, tools, maxTokens, reasoningEffort, signal } = opts;
  const c = client(provider);
  const { system, messages: msgs } = toAnthropic(messages);
  let max = Number(maxTokens) || MAX_TOKENS_DEFAULT;
  const drop = new Set(); // optional features to leave out after a 400 (proxies, older models)
  for (let attempt = 0; ; attempt++) {
    const params = { model, max_tokens: max, messages: msgs, cache_control: { type: 'ephemeral' } };
    if (system) params.system = system;
    const toolDefs = toolsFor(tools);
    if (toolDefs.length) params.tools = drop.has('eager') ? toolDefs.map(({ eager_input_streaming, ...t }) => t) : toolDefs;
    const betas = [];
    if (!drop.has('thinking')) {
      const tp = thinkingParams(model, reasoningEffort, max);
      if (tp.thinking) params.thinking = drop.has('binding') && tp.thinking.block_binding ? { type: tp.thinking.type, display: tp.thinking.display } : tp.thinking;
      if (tp.effort && !drop.has('effort')) params.output_config = { effort: tp.effort };
      if (tp.betas && !drop.has('binding')) betas.push(...tp.betas);
    }
    if (hasServerFallbacks(bare(model)) && !drop.has('fallbacks')) { params.fallbacks = 'default'; betas.push(BETA_FALLBACK); }
    if (betas.length) params.betas = [...new Set(betas)];

    try {
      return await runStream(c, params, signal, cb);
    } catch (err) {
      if (signal?.aborted) throw err;
      const e = toLLMError(err);
      const body = `${e.message} ${e.body || ''}`;
      if (e.status === 400 && attempt < 6) {
        // Leave out whichever optional feature the endpoint rejected, then retry.
        if (/fallback/i.test(body) && !drop.has('fallbacks')) { drop.add('fallbacks'); continue; }
        if (/block_binding|thinking-binding|anthropic-beta/i.test(body) && !drop.has('binding')) { drop.add('binding'); continue; }
        if (/eager_input_streaming/i.test(body) && !drop.has('eager')) { drop.add('eager'); continue; }
        if (/effort|output_config/i.test(body) && !drop.has('effort')) { drop.add('effort'); continue; }
        if (/thinking/i.test(body) && !drop.has('thinking')) { drop.add('thinking'); cb.onRetry?.({ attempt, delay: 0, error: 'Thinking setting not supported by this model; retrying without it' }); continue; }
        if (/max_tokens/i.test(body) && max > 8192) { max = Math.max(4096, Math.floor(max / 4)); continue; }
      }
      // A tool input the SDK couldn't parse (or a dropped connection): re-issue the turn, twice at most.
      if (!(err instanceof Anthropic.APIError) && !(err instanceof LLMError) && attempt < 2) {
        cb.onRetry?.({ attempt, delay: 0, error: `Stream interrupted (${e.message}); retrying` });
        continue;
      }
      throw e;
    }
  }
}

async function runStream(c, params, signal, cb) {
  const stream = c.beta.messages.stream(params, { signal });
  const calls = new Map(); // block index -> { id, type, function: { name, arguments } }
  let order = 0;
  for await (const ev of stream) {
    if (ev.type === 'content_block_start') {
      const b = ev.content_block;
      if (b.type === 'tool_use') {
        const tc = { id: b.id, type: 'function', function: { name: b.name, arguments: '' } };
        calls.set(ev.index, { tc, i: order++ });
        cb.onToolCallStart?.(calls.get(ev.index).i, tc);
        cb.onToolCallDelta?.(calls.get(ev.index).i, tc);
      }
    } else if (ev.type === 'content_block_delta') {
      const d = ev.delta;
      if (d.type === 'text_delta' && d.text) cb.onText?.(d.text);
      else if (d.type === 'thinking_delta' && d.thinking) cb.onReasoning?.(d.thinking);
      else if (d.type === 'input_json_delta' && calls.has(ev.index)) {
        const e = calls.get(ev.index);
        e.tc.function.arguments += d.partial_json || '';
        cb.onToolCallDelta?.(e.i, e.tc);
      }
    }
  }
  const msg = await stream.finalMessage();
  return resultFrom(msg);
}

/** Final message -> Operator's result shape. Only blocks after the last fallback boundary count. */
function resultFrom(msg) {
  const content = msg.content || [];
  const start = content.map((b) => b.type).lastIndexOf('fallback') + 1;
  const tail = content.slice(start);
  const text = tail.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const reasoning = content.filter((b) => b.type === 'thinking').map((b) => b.thinking || '').join('\n\n');
  const toolCalls = tail.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
  const u = msg.usage || {};
  const cached = u.cache_read_input_tokens || 0;
  if (msg.stop_reason === 'refusal' && !text.trim() && !toolCalls.length) {
    const cat = msg.stop_details?.category;
    throw new LLMError(`Claude declined this request${cat ? ` (${cat})` : ''}.${msg.stop_details?.explanation ? ` ${msg.stop_details.explanation}` : ''} Try rephrasing, or pick another model.`, { status: 200, retryable: false });
  }
  return {
    content: text,
    reasoning,
    // A refusal can cut a tool call off mid-input: never run that turn's tools.
    toolCalls: msg.stop_reason === 'refusal' ? [] : toolCalls,
    finishReason: FINISH[msg.stop_reason] || msg.stop_reason || 'stop',
    usage: {
      prompt_tokens: (u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0),
      completion_tokens: u.output_tokens || 0,
      prompt_tokens_details: { cached_tokens: cached },
    },
    model: msg.model,
    raw: { model: msg.model, content },
  };
}

/** Model list with context windows, from the Models API. */
async function listAnthropicModels(provider) {
  const c = client(provider);
  const out = [];
  try {
    for await (const m of c.models.list({ limit: 100 })) out.push({ id: m.id, name: m.display_name, context_length: m.max_input_tokens, max_tokens: m.max_tokens });
  } catch (e) { throw toLLMError(e); }
  return out;
}

module.exports = { streamAnthropic, listAnthropicModels, toAnthropic, thinkingParams, resultFrom, client };
