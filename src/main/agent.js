'use strict';
// The agent loop: streams model output, executes tool calls (parallel when
// safe), enforces permissions, manages context compaction, and emits granular
// events for the UI. Has no Electron dependency so it can be tested headless.

const fs = require('fs/promises');
const crypto = require('crypto');
const { streamChat, complete } = require('./llm');
const models = require('./models');
const { buildSystemPrompt, projectInstructions, mcpSection, COMPACT_PROMPT } = require('./prompt');
const permissions = require('./permissions');
const repair = require('./repair');
const { Jobs, describeJob } = require('./jobs');
const subagents = require('./subagents');
const { describeActivity } = require('./activity');
const { isChat } = require('./chat');
const { folderExists, missingFolderMessage } = require('./projects');
const { readFile, writeFile, editFile, listDir } = require('./tools/fs');
const { glob, grep } = require('./tools/search');
const { bash, bashOutput, killShell, killTree } = require('./tools/shell');
const { webFetch, todoWrite } = require('./tools/misc');

const { makeWebSearchTool, makeDeepResearchTool } = require('./tools/research');
const BUILTIN_TOOLS = [readFile, listDir, glob, grep, editFile, writeFile, bash, bashOutput, killShell, webFetch, todoWrite];
const MAX_TURNS = 250;
const MAX_OVERFLOW_RETRIES = 2; // compact-and-retry attempts per run when a request is too big
const TODO_STALE_STEPS = 6; // steps without a todo_write before reminding the model
const uid = () => crypto.randomBytes(6).toString('hex');

function estimateTokens(messages) {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) for (const p of m.content) chars += p.type === 'text' ? p.text.length : 3000;
    if (m.tool_calls) for (const tc of m.tool_calls) chars += tc.function.arguments.length + 20;
  }
  return Math.ceil(chars / 3.6);
}

// Short, identifying arguments worth showing on a tool card while its JSON is still streaming.
const PREVIEW_KEYS = { path: 'path', file_path: 'path', filepath: 'path', file: 'path', command: 'command', description: 'description', pattern: 'pattern', glob: 'glob', url: 'url', shell_id: 'shell_id', offset: 'offset', limit: 'limit' };

/** Pull string/number fields out of partial JSON like `{"path": "src/ap` → { path: 'src/ap' }. */
function partialFields(raw) {
  const out = {};
  const s = String(raw || '').slice(0, 4000);
  for (const m of s.matchAll(/"([A-Za-z_]+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)("?)|(-?\d+))/g)) {
    const key = PREVIEW_KEYS[m[1]];
    if (!key || key in out) continue;
    if (m[4] != null) { out[key] = Number(m[4]); continue; }
    let v = m[2].replace(/\\$/, '');
    try { v = JSON.parse(`"${v}"`); } catch {}
    out[key] = v.slice(0, 300);
  }
  return out;
}

/** Convert stored messages to wire format: strip private fields, repair tool-call pairing, lift tool images. */
/** keepRaw: keep Claude's raw content blocks on assistant turns (Anthropic provider), for exact replay. */
function toApi(messages, { keepRaw = false } = {}) {
  const out = [];
  let pendingImages = [];
  const flush = () => {
    if (!pendingImages.length) return;
    out.push({ role: 'user', content: [{ type: 'text', text: 'Images returned by the tool call(s) above:' }, ...pendingImages.map((url) => ({ type: 'image_url', image_url: { url } }))] });
    pendingImages = [];
  };
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'tool') flush();
    if (m._ui) continue; // UI-only notices
    const clean = {};
    for (const k of Object.keys(m)) if (!k.startsWith('_')) clean[k] = m[k];
    if (keepRaw && m.role === 'assistant' && m._anthropic) clean._anthropic = m._anthropic;
    if (m.role === 'assistant') {
      if (clean.tool_calls) clean.tool_calls = clean.tool_calls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.function.name, arguments: validJsonArgs(tc.function.arguments) } }));
      if (!clean.content && !clean.tool_calls?.length) clean.content = '(no content)';
      if (clean.tool_calls && !clean.tool_calls.length) delete clean.tool_calls;
      if (clean.content == null) clean.content = '';
      out.push(clean);
      // Ensure every tool call has a result.
      if (m.tool_calls?.length) {
        const ids = new Set();
        let j = i + 1;
        while (j < messages.length && messages[j].role === 'tool') { ids.add(messages[j].tool_call_id); j++; }
        const missing = m.tool_calls.filter((tc) => !ids.has(tc.id));
        if (missing.length) {
          // emit existing tool messages first, then synthesize missing
          for (let k = i + 1; k < j; k++) {
            const t = messages[k];
            out.push({ role: 'tool', tool_call_id: t.tool_call_id, content: String(t.content ?? '') });
            if (t._image) pendingImages.push(t._image);
          }
          for (const tc of missing) out.push({ role: 'tool', tool_call_id: tc.id, content: 'Tool call was interrupted before completion.' });
          i = j - 1;
        }
      }
      continue;
    }
    if (m.role === 'tool') {
      clean.content = String(clean.content ?? '');
      out.push(clean);
      if (m._image) pendingImages.push(m._image);
      continue;
    }
    out.push(clean);
  }
  flush();
  return out;
}

/** Providers reject histories containing malformed tool-call JSON; never send one. */
function validJsonArgs(raw) {
  if (typeof raw !== 'string') return JSON.stringify(raw ?? {});
  try { const v = JSON.parse(raw); if (v && typeof v === 'object' && !Array.isArray(v)) return raw; } catch {}
  return '{}';
}

function parseArgs(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch {}
  // Repair common issues: trailing garbage / code fences
  const s = String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { return JSON.parse(s); } catch {}
  const first = s.indexOf('{'), last = s.lastIndexOf('}');
  if (first !== -1 && last > first) { try { return JSON.parse(s.slice(first, last + 1)); } catch {} }
  throw new Error(`Invalid JSON arguments: ${String(raw).slice(0, 200)}`);
}

function textOfContent(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (p.type === 'text' ? p.text : '[image]')).join('\n');
  return '';
}

function clip(s, max) {
  s = String(s ?? '');
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  return s.slice(0, head) + `\n…[${s.length - max} chars omitted]…\n` + s.slice(-(max - head));
}

/**
 * Shorten a sub-agent's old tool output in place (all but the last two results) so its request fits.
 * Returns whether anything was cut.
 */
function trimToolOutput(messages) {
  const tools = messages.filter((m) => m.role === 'tool');
  let cut = false;
  for (const m of tools.slice(0, -2)) {
    const t = typeof m.content === 'string' ? m.content : textOfContent(m.content);
    if (t.length <= 2000) continue;
    m.content = `${t.slice(0, 1500)}\n…[${(t.length - 1500).toLocaleString()} characters cut to fit the context window]`;
    cut = true;
  }
  return cut;
}

/** Render messages as compact plain-text transcript entries for summarization. */
function transcriptEntries(msgs) {
  const out = [];
  for (const m of msgs) {
    if (m._ui) continue;
    if (m.role === 'user') {
      if (m._summary) out.push(`[Summary of earlier conversation]\n${textOfContent(m.content)}`);
      else if (!m._hidden) out.push(`[User]\n${clip(textOfContent(m.content), 8000)}`);
    } else if (m.role === 'assistant') {
      const parts = [];
      if (m.content) parts.push(clip(textOfContent(m.content), 6000));
      for (const tc of m.tool_calls || []) parts.push(`(called ${tc.function.name} ${clip(tc.function.arguments, 1200)})`);
      if (parts.length) out.push(`[Assistant]\n${parts.join('\n')}`);
    } else if (m.role === 'tool') {
      out.push(`[Tool result${m._status === 'error' ? ' — error' : ''}]\n${clip(m.content, 2000)}`);
    }
  }
  return out;
}

class Agent {
  /**
   * @param {object} o
   * @param {object} o.session        persisted session object (mutated in place)
   * @param {() => object} o.getConfig
   * @param {(type, payload) => void} o.emit
   * @param {(req) => Promise<{decision, feedback}>} o.requestPermission
   * @param {() => void} o.persist
   * @param {object} [o.mcp]          MCPManager
   */
  constructor({ session, getConfig, emit, requestPermission, persist, mcp, connectors, scheduled, browser, onLearnedContext }) {
    this.session = session;
    this.onLearnedContext = onLearnedContext;
    this.getConfig = getConfig;
    this._emit = emit;
    this.requestPermission = requestPermission;
    this.persist = persist || (() => {});
    this.mcp = mcp;
    this.connectors = connectors;
    this.scheduled = scheduled; // scheduled-task tools ({ tools(session) }), main agent only
    this.browser = browser; // built-in browser tools ({ tools(), prompt }), main agent only
    this.running = false;
    this.queue = [];
    this.abortController = null;
    this.fileState = new Map();
    this.shells = new Map();
    this.liveSubs = new Map(); // sub-agent record id -> its job (see subagents.js)
    this.jobs = new Jobs({ onChange: (jobs) => { this.syncSubagents(); this.emit('jobs', { jobs, subagents: this.subagentList() }); }, onFinish: (job) => this.onJobFinished(job) });
    this.jobNotices = []; // finished background jobs to tell the model about
    this.deltaBuf = null;
    this.deltaTimer = null;
    session.rules ||= [];
    session.todos ||= [];
    session.changes ||= {};
    session.usage ||= { input: 0, output: 0, cached: 0, requests: 0 };
  }

  emit(type, payload = {}) { this._emit(type, payload); }

  provider() {
    const cfg = this.getConfig();
    const p = cfg.providers.find((x) => x.id === this.session.providerId) || cfg.providers.find((x) => x.id === cfg.activeProviderId) || cfg.providers[0];
    if (!p) throw new Error('No provider configured. Open Settings to add an OpenAI-compatible endpoint.');
    return p;
  }
  model() {
    const cfg = this.getConfig();
    const m = this.session.model || this.provider().defaultModel || cfg.defaultModel;
    if (!m) throw new Error('No model selected. Choose a model in the header or Settings.');
    return m;
  }
  contextWindow() {
    let w = Number(this.ctxWindow || this.getConfig().contextWindow || 128000);
    // A request bigger than the reported window went through: the report is wrong, so it can't be the limit.
    const fit = this.provenFit;
    if (fit && fit.tokens > w && this.ctxSource !== 'override') {
      let key = ''; try { key = `${this.provider().id}|${this.model()}`; } catch {}
      if (fit.key === key) w = Math.max(fit.tokens, Number(this.getConfig().contextWindow || 128000));
    }
    // After a request overflowed a limit nobody reported, plan with what actually failed.
    return this.overflowCap && this.overflowCap < w ? this.overflowCap : w;
  }

  /** Auto-detect the model's context window (cached per provider/model). */
  async resolveContextWindow({ fresh = false } = {}) {
    let provider, model;
    try { provider = this.provider(); model = this.model(); } catch { return; }
    const r = await models.resolveContextWindow(provider, model, { fresh }).catch(() => ({ contextWindow: null, source: 'unknown' }));
    const changed = r.contextWindow !== this.ctxWindow || r.source !== this.ctxSource;
    if (r.contextWindow !== this.ctxWindow) this.overflowCap = null; // a different model or a newly learned limit
    this.ctxWindow = r.contextWindow;
    this.ctxSource = r.contextWindow ? r.source : 'fallback';
    this.session.contextWindow = this.contextWindow();
    this.session.contextSource = this.ctxSource;
    if (changed) this.emit('context', { contextWindow: this.contextWindow(), source: this.ctxSource });
  }

  allTools({ subagent = false } = {}) {
    const cfg = this.getConfig();
    // A chat has no project to work in: no file, shell, sub-agent, scheduling or browser tools.
    const chat = isChat(this.session);
    let tools = chat ? [webFetch] : [...BUILTIN_TOOLS];
    // The task list belongs to the main agent; a sub-agent writing it would clobber the user's view.
    if (subagent) tools = tools.filter((t) => t.name !== 'todo_write');
    if (!chat && !subagent && cfg.enableSubagents !== false) tools.push(this.taskTool());
    if (!chat && !subagent) tools.push(...this.jobTools());
    if (this.mcp) tools.push(...this.mcp.tools());
    if (this.connectors) tools.push(...this.connectors.tools(this.session, { subagent }));
    if (!chat && this.scheduled && !subagent) tools.push(...this.scheduled.tools(this.session));
    if (!chat && this.browser && !subagent && cfg.enableBrowser !== false) tools.push(...this.browser.tools());
    if (cfg.enableResearch !== false) {
      tools.push(makeWebSearchTool(this.getConfig));
      if (!subagent) tools.push(makeDeepResearchTool(this));
    }
    if (cfg.disabledTools?.length) tools = tools.filter((t) => !cfg.disabledTools.includes(t.name));
    if (this.session.mode === 'plan') tools = tools.filter((t) => t.kind === 'read' || t.kind === 'meta' || t.kind === 'network' || t.name === 'task');
    return tools;
  }

  /** Connector guidance, plus the browser's when its tools are on. */
  extraPrompts(tools) {
    const out = [...(this.connectors?.prompts(this.session) || [])];
    if (this.browser?.prompt && tools.some((t) => t.browser)) out.push(this.browser.prompt);
    return out;
  }

  toolSchemas(tools) {
    return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  status(text) {
    // Called on every streamed chunk; only tell the UI when something changed.
    const key = `${this.running}|${text || ''}`;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.emit('state', { running: this.running, status: text || null });
  }

  /** Instructions from MCP servers that have at least one tool available in this request. */
  mcpInstructions(tools) {
    const list = this.mcp?.instructions?.() || [];
    if (!list.length) return [];
    const servers = new Set(tools.filter((t) => t.name.startsWith('mcp__')).map((t) => t.name.split('__')[1]));
    const sanitize = (n) => String(n).replace(/[^a-zA-Z0-9_-]/g, '_');
    return list.filter((x) => servers.has(sanitize(x.server)));
  }

  /**
   * What fills the context window, by category (like Claude Code's /context).
   * Tool schemas and prompt parts are estimated; when the endpoint has reported the real
   * prompt size, the total matches it and messages absorb the difference.
   */
  contextBreakdown() {
    const cfg = this.getConfig();
    const tok = (s) => Math.ceil(String(s || '').length / 3.6);
    const tokJson = (o) => Math.ceil(JSON.stringify(o).length / 3.1);
    const tools = this.allTools();
    const schema = (t) => tokJson({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } });
    const builtin = tools.filter((t) => !t.name.startsWith('mcp__') && !t.connector).map((t) => ({ name: t.name, tokens: schema(t) }));
    const connectorTools = tools.filter((t) => t.connector).map((t) => ({ name: t.name, tokens: schema(t) }));
    const mcpTools = tools.filter((t) => t.name.startsWith('mcp__')).map((t) => { const [, server, ...rest] = t.name.split('__'); return { name: rest.join('__'), server, tokens: schema(t) }; });
    const system = buildSystemPrompt({ cwd: this.session.cwd, chat: isChat(this.session), mode: this.session.mode, customInstructions: cfg.customInstructions, toolNames: tools.map((t) => t.name), mcpInstructions: this.mcpInstructions(tools), connectorPrompts: this.extraPrompts(tools) });
    const project = projectInstructions(this.session.cwd, { chat: isChat(this.session) });
    let projectTok = project ? tok(project) + 20 : 0;
    let customTok = cfg.customInstructions?.trim() ? tok(cfg.customInstructions.trim()) + 8 : 0;
    const mcpInstr = this.mcpInstructions(tools);
    const mcpInstrChildren = mcpInstr.map((x) => ({ label: x.server, tokens: tok(x.text) + 6 }));
    let mcpInstrTok = mcpInstr.length ? tok(mcpSection(mcpInstr)) : 0;
    let systemTok = Math.max(0, tok(system) - projectTok - customTok - mcpInstrTok);

    // Messages, as sent on the wire.
    const parts = { user: 0, assistant: 0, toolCalls: 0, toolResults: 0, images: 0, summary: 0 };
    const counts = { user: 0, assistant: 0, toolCalls: 0, toolResults: 0, images: 0, summary: 0 };
    const big = [];
    const textTok = (c) => (typeof c === 'string' ? tok(c) : Array.isArray(c) ? c.reduce((n, p) => n + (p.type === 'text' ? tok(p.text) : 0), 0) : 0);
    const imgCount = (c) => (Array.isArray(c) ? c.filter((p) => p.type === 'image_url').length : 0);
    const IMG = 1500;
    const names = new Map();
    for (const m of this.session.messages) {
      if (m._ui) continue;
      for (const tc of m.tool_calls || []) names.set(tc.id, tc.function.name);
      const imgs = imgCount(m.content) + (m._image ? 1 : 0);
      if (imgs) { parts.images += imgs * IMG; counts.images += imgs; }
      const t = textTok(m.content) + 4;
      if (m.role === 'user') {
        if (m._summary || /^\[Summary of earlier conversation/.test(typeof m.content === 'string' ? m.content : '')) { parts.summary += t; counts.summary++; }
        else { parts.user += t; counts.user++; }
      } else if (m.role === 'assistant') {
        if (m.content) { parts.assistant += t; counts.assistant++; }
        for (const tc of m.tool_calls || []) { parts.toolCalls += tok(tc.function.arguments) + 12; counts.toolCalls++; }
      } else if (m.role === 'tool') {
        parts.toolResults += t; counts.toolResults++;
        big.push({ label: names.get(m.tool_call_id) || 'tool result', tokens: t });
      }
    }
    let fixed = systemTok + projectTok + customTok + mcpInstrTok + connectorTools.reduce((n, t) => n + t.tokens, 0) + builtin.reduce((n, t) => n + t.tokens, 0) + mcpTools.reduce((n, t) => n + t.tokens, 0);
    let msgTotal = Object.values(parts).reduce((a, b) => a + b, 0);
    const reported = this.session.contextTokens || 0;
    let exact = false;
    const scaleMsgs = (f) => {
      for (const k of Object.keys(parts)) parts[k] = Math.round(parts[k] * f);
      for (const b of big) b.tokens = Math.round(b.tokens * f);
    };
    if (reported > 0 && msgTotal > 0 && this.session.messages.length) {
      exact = true;
      if (reported > fixed) {
        // Calibrate the message estimate to the size the endpoint reported.
        scaleMsgs((reported - fixed) / msgTotal);
        msgTotal = reported - fixed;
      } else {
        // The endpoint counts fewer tokens than estimated overall: scale everything down to match.
        const f = reported / (fixed + msgTotal);
        scaleMsgs(f);
        for (const t of [...builtin, ...mcpTools, ...connectorTools]) t.tokens = Math.round(t.tokens * f);
        systemTok = Math.round(systemTok * f); projectTok = Math.round(projectTok * f); customTok = Math.round(customTok * f); mcpInstrTok = Math.round(mcpInstrTok * f);
        for (const c of mcpInstrChildren) c.tokens = Math.round(c.tokens * f);
        fixed = systemTok + projectTok + customTok + mcpInstrTok + connectorTools.reduce((n, t) => n + t.tokens, 0) + builtin.reduce((n, t) => n + t.tokens, 0) + mcpTools.reduce((n, t) => n + t.tokens, 0);
        msgTotal = Object.values(parts).reduce((a, b) => a + b, 0);
      }
    }
    const windowSize = this.contextWindow();
    const used = fixed + msgTotal;
    const buffer = cfg.autoCompact !== false ? Math.round(windowSize * (1 - (cfg.compactThreshold || 0.85))) : 0;
    big.sort((a, b) => b.tokens - a.tokens);
    return {
      window: windowSize,
      source: this.ctxSource || this.session.contextSource || 'fallback',
      used,
      exact,
      autoCompact: cfg.autoCompact !== false,
      threshold: cfg.compactThreshold || 0.85,
      categories: [
        { key: 'messages', label: 'Messages', tokens: msgTotal, children: [
          { label: 'Your messages', tokens: parts.user, count: counts.user },
          { label: 'Assistant replies', tokens: parts.assistant, count: counts.assistant },
          { label: 'Tool calls', tokens: parts.toolCalls, count: counts.toolCalls },
          { label: 'Tool results', tokens: parts.toolResults, count: counts.toolResults },
          { label: 'Images', tokens: parts.images, count: counts.images },
          { label: 'Compacted summary', tokens: parts.summary, count: counts.summary },
        ].filter((c) => c.tokens > 0) },
        { key: 'tools', label: 'System tools', tokens: builtin.reduce((n, t) => n + t.tokens, 0), children: builtin.map((t) => ({ label: t.name, tokens: t.tokens })) },
        { key: 'connectors', label: 'Connector tools', tokens: connectorTools.reduce((n, t) => n + t.tokens, 0), children: connectorTools.map((t) => ({ label: t.name, tokens: t.tokens })) },
        { key: 'mcp', label: 'MCP tools', tokens: mcpTools.reduce((n, t) => n + t.tokens, 0), children: mcpTools.map((t) => ({ label: `${t.server} › ${t.name}`, tokens: t.tokens })) },
        { key: 'system', label: 'System prompt', tokens: systemTok },
        { key: 'project', label: 'Project instructions', tokens: projectTok, hint: 'AGENTS.md / CLAUDE.md / .operator/INSTRUCTIONS.md' },
        { key: 'custom', label: 'Custom instructions', tokens: customTok, hint: 'Settings → Instructions' },
        { key: 'mcpInstructions', label: 'MCP server instructions', tokens: mcpInstrTok, hint: 'Guidance MCP servers send about their tools', children: mcpInstrChildren },
      ],
      buffer,
      free: Math.max(0, windowSize - used - buffer),
      largest: big.slice(0, 5).filter((b) => b.tokens > 0),
    };
  }

  // ---------------------------------------------------------------- public API

  /** Send user input. If a run is active, the message is queued and injected at the next step. */
  send(content, { display, attachments } = {}) {
    const msg = { role: 'user', content, _id: uid(), _ts: Date.now() };
    if (display != null && display !== '') msg._display = display;
    if (attachments?.length) { msg._attachments = attachments; if (msg._display == null) msg._display = ''; }
    if (this.running) {
      this.queue.push(msg);
      this.emit('queued', { count: this.queue.length, message: msg });
      return;
    }
    this.session.messages.push(msg);
    this.emit('message', { message: msg });
    this.persist();
    this.run();
  }

  abort() {
    if (this.abortController) this.abortController.abort(new Error('Interrupted by user'));
  }

  dispose() {
    this.disposed = true; // the session is going away: nothing more is saved for it
    this.abort();
    this.jobs.cancelAll();
    for (const s of this.shells.values()) killTree(s.proc);
    this.shells.clear();
  }

  async run() {
    if (this.running) return;
    this.running = true;
    // A task list finished in an earlier run is done with: this run starts without one.
    if (this.session.todos?.length && !this.openTodos().length) { this.session.todos = []; this.emit('todos', { todos: [] }); }
    // Only remind about a task list the agent used during this run (a resumed list counts).
    this.todosTouched = !!this.resumingTodos;
    this.resumingTodos = false;
    this.failures = new Map(); // repeated identical tool failures this run
    this.turnsSinceTodo = 0; // steps since the task list was last updated
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const runInfo = { startLen: this.session.messages.length, startedAt: Date.now(), ok: true };
    this.clearSuggestion();
    this.status('Thinking…');
    try {
      if (!folderExists(this.session.cwd)) throw new Error(missingFolderMessage(this.session.cwd));
      await this.loop(this.session.messages, { signal, depth: 0 });
    } catch (err) {
      runInfo.ok = false;
      if (!signal.aborted) {
        this.emit('error', { message: err.message || String(err) });
        this.addNotice(`Error: ${err.message || err}`, 'error');
      }
    } finally {
      if (signal.aborted) this.addNotice('Interrupted by user.', 'interrupt');
      // Leftover queued messages after interruption get committed so they're not lost.
      if (this.queue.length && signal.aborted) {
        for (const m of this.queue.splice(0)) { this.session.messages.push(m); this.emit('message', { message: m }); }
      }
      this.running = false;
      this.abortController = null;
      this.session.updatedAt = Date.now();
      this.persist();
      this.status(null);
      this.emit('done', {});
      if (this.queue.length) { const m = this.queue.splice(0); for (const x of m) this.session.messages.push(x); this.run(); }
      else if (!signal.aborted && this.jobNotices.some((j) => !j.notified) && this.getConfig().backgroundResume !== false) {
        // A background job finished during this run's last step: follow up on it now.
        const j = this.jobNotices.find((x) => !x.notified);
        this.addNotice(`Background ${j.kind === 'agent' ? 'task' : 'command'} “${j.label}” ${j.status === 'done' ? 'finished' : j.status}. Operator is following up.`, 'info');
        this.run();
      }
      this.maybeTitle();
      if (runInfo.ok && !signal.aborted && !this.running) this.maybeRecap(runInfo);
      else if (!this.running) this.setSuggestion(signal.aborted ? 'Continue where you left off' : 'Try that again');
    }
  }

  /**
   * Models often stop updating the task list partway through long work, so the user's
   * Tasks panel shows finished steps as open. After several steps without an update,
   * remind the model (hidden from the transcript) to bring the list up to date.
   */
  nudgeStaleTodos(messages, toolCalls) {
    if (toolCalls.some((tc) => tc.function.name === 'todo_write')) return; // setTodos already reset the count
    this.turnsSinceTodo = (this.turnsSinceTodo || 0) + 1;
    const todos = this.session.todos || [];
    const open = todos.filter((t) => t.status === 'pending' || t.status === 'in_progress');
    if (!open.length || this.turnsSinceTodo < TODO_STALE_STEPS) return;
    this.turnsSinceTodo = 0;
    const mark = { completed: 'x', in_progress: '~', cancelled: '-', pending: ' ' };
    messages.push({
      role: 'user', _hidden: true, _id: uid(), _ts: Date.now(),
      content: `[System reminder] Your task list hasn't been updated in the last ${TODO_STALE_STEPS} steps. The user sees it as:\n${todos.map((t) => `[${mark[t.status] || ' '}] ${t.content}`).join('\n')}\n\nIf any of these are finished, call todo_write now with the full list: mark finished items "completed" and the one you're working on "in_progress". If the list no longer matches your work, replace it. Then continue. Don't mention this reminder to the user.`,
    });
  }

  /** The next prompt shown faded in the message box (Tab accepts it). */
  setSuggestion(text) {
    if (this.getConfig().promptSuggestions === false || !text) return;
    this.session.suggestion = text;
    this.emit('suggestion', { text });
    this.persist();
  }

  /** A suggestion for an idle session that has none yet (e.g. one opened from before suggestions existed). */
  async suggestNow() {
    if (this.running || this.session.suggestion || this.getConfig().promptSuggestions === false) return;
    const msgs = this.session.messages;
    let start = msgs.length;
    while (start > 0 && !(msgs[start - 1].role === 'user' && !msgs[start - 1]._ui && !msgs[start - 1]._hidden)) start--;
    if (!start) return;
    await this.maybeRecap({ startLen: start, startedAt: Date.now(), suggestOnly: true });
  }

  clearSuggestion() {
    if (!this.session.suggestion) return;
    delete this.session.suggestion;
    this.emit('suggestion', { text: '' });
  }

  /**
   * After a run: a short summary and next steps (for task-like runs that used tools) and a
   * suggested next prompt, from one small background model call. Dropped if the user has
   * moved on by the time it returns.
   */
  async maybeRecap({ startLen, startedAt, suggestOnly = false }) {
    const cfg = this.getConfig();
    const wantRecap = cfg.recap !== false && !suggestOnly;
    const wantSuggest = cfg.promptSuggestions !== false;
    if (!wantRecap && !wantSuggest) return;
    const msgs = this.session.messages;
    // Include the request that started this run.
    let from = startLen;
    while (from > 0 && !(msgs[from - 1].role === 'user' && !msgs[from - 1]._ui && !msgs[from - 1]._hidden)) from--;
    from = Math.max(0, from - 1);
    const run = msgs.slice(from);
    const toolMsgs = run.filter((m) => m.role === 'tool');
    const lastAssistant = [...run].reverse().find((m) => m.role === 'assistant' && m.content);
    // There's always a suggestion: when the model can't give one, a plain next step.
    const fallback = toolMsgs.length ? 'Check that it works' : 'Tell me more';
    if (!lastAssistant) { if (wantSuggest) this.setSuggestion(fallback); return; }
    const isTask = wantRecap && toolMsgs.length >= 2;
    if (!isTask && !wantSuggest) return;

    const files = new Map();
    for (const m of toolMsgs) {
      const d = m._meta;
      if (d?.diff == null || !d.path) continue;
      const f = files.get(d.path) || { path: d.path, added: 0, removed: 0 };
      f.added += d.added || 0; f.removed += d.removed || 0;
      files.set(d.path, f);
    }
    const errors = toolMsgs.filter((m) => m._status === 'error').length;
    const earlier = transcriptEntries(msgs.slice(Math.max(0, from - 6), from)).join('\n\n').slice(-3000);
    const transcript = transcriptEntries(run).join('\n\n');
    const clipped = transcript.length > 14000 ? transcript.slice(0, 4000) + '\n…\n' + transcript.slice(-10000) : transcript;
    const prompt = `You are reviewing one turn of ${isChat(this.session) ? 'a chat with an AI assistant' : 'a coding-agent session'} to help the user continue.${earlier ? `\n\nEarlier context (for reference):\n${earlier}` : ''}

The turn:
${clipped}

Reply with a JSON object only:
{
${isTask ? `  "summary": "2-3 plain sentences for the user: what is now true or changed, and what was not done, failed or not verified. No preamble, no markdown.",
  "next_steps": ["up to 3 concrete follow-ups the user is likely to want, each written as a short instruction they could send to the agent (max 12 words), most useful first; [] if the work is complete and nothing obvious follows"],
` : ''}  "suggestion": "the single message the user is most likely to send next, in their voice, max 12 words. Always give one: if nothing specific stands out, the most natural follow-up (e.g. run the tests, commit, or a question about the answer)."
}
Base everything on the transcript. Don't suggest things already done. Don't invent problems.`;
    const myLen = msgs.length;
    let data;
    try {
      const raw = await complete({ provider: this.provider(), model: cfg.titleModel || this.model(), messages: [{ role: 'user', content: prompt }], maxTokens: 1500 });
      const text = String(raw).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      data = repair.repairJson(text.slice(text.indexOf('{'))).value;
    } catch {
      if (wantSuggest && !this.running && msgs.length === myLen && this.session.messages === msgs) this.setSuggestion(fallback);
      return;
    }
    if (this.running || msgs.length !== myLen || this.session.messages !== msgs) return; // user moved on
    data = data && typeof data === 'object' ? data : {};
    const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
    const next = isTask ? (Array.isArray(data.next_steps) ? data.next_steps : []).map((x) => clean(x, 160)).filter(Boolean).slice(0, 3) : [];
    const summary = isTask ? clean(data.summary, 800) : '';
    if (summary) {
      const recap = {
        role: 'user', _ui: 'recap', _id: uid(), _ts: Date.now(), content: summary,
        _recap: { summary, next, ms: Date.now() - startedAt, tools: toolMsgs.length, errors, files: [...files.values()] },
      };
      msgs.push(recap);
      this.emit('message', { message: recap });
    }
    const suggestion = wantSuggest ? clean(data.suggestion, 200) || next[0] || fallback : '';
    if (suggestion) { this.session.suggestion = suggestion; this.emit('suggestion', { text: suggestion }); }
    this.persist();
  }

  looksLikeOversized(err, apiMessages) {
    if (models.isContextOverflow(err.message) || err.status === 413) return true;
    const msg = String(err.message || '');
    if (/api.?key|unauthori[sz]ed|forbidden|permission|not found|does not exist|invalid model|quota|billing|rate.?limit/i.test(msg)) return false;
    const used = Math.max(this.session.contextTokens || 0, estimateTokens(apiMessages));
    const opaque = !err.status || [400, 422, 500].includes(err.status);
    return opaque && used > this.contextWindow() * 0.6;
  }

  /** Re-run the agent on the current history, optionally compacting first (used after errors). */
  /** Tasks still to do: an unfinished list survives interrupted runs and restarts, and can be resumed. */
  openTodos() { return (this.session.todos || []).filter((t) => t.status === 'pending' || t.status === 'in_progress'); }

  /** Pick an unfinished task list back up: tell the model where it stands and carry on from there. */
  resumeTodos() {
    if (this.running) throw new Error('Wait for the agent to finish first.');
    const open = this.openTodos();
    if (!open.length) throw new Error('There are no unfinished tasks to resume.');
    const mark = { completed: 'x', in_progress: '~', cancelled: '-', pending: ' ' };
    const list = this.session.todos.map((t) => `[${mark[t.status] || ' '}] ${t.content}`).join('\n');
    this.resumingTodos = true;
    this.send(`Resume the task list from where it was left. It currently stands as ([x] done, [~] in progress, [ ] pending, [-] cancelled):\n${list}\n\nA task marked in progress may be half done: check its actual state before continuing. Work through the ${open.length} unfinished task${open.length === 1 ? '' : 's'} in order, and keep the list current with todo_write as you go.`, { display: 'Resume tasks' });
    return true;
  }

  async retry({ compact = false } = {}) {
    if (this.running) return false;
    if (compact) await this.compact({ signal: new AbortController().signal });
    this.run();
    return true;
  }

  addNotice(text, kind = 'info') {
    const msg = { role: 'user', content: text, _ui: kind, _id: uid(), _ts: Date.now() };
    this.session.messages.push(msg);
    this.emit('message', { message: msg });
  }

  // ---------------------------------------------------------------- loop

  async loop(messages, { signal, depth, onEvent, inbox = null }) {
    const cfg = this.getConfig();
    const sub = depth > 0;
    const ev = sub ? onEvent || (() => {}) : (t, p) => this.emit(t, p);
    let finalText = '';
    let overflowTries = 0; // compact-and-retry attempts after a request didn't fit (main agent)
    let trimmedForOverflow = false; // the same, for a sub-agent: old tool output is cut once
    let compactFloor = null; // size right after this run's last compaction
    let todoNudged = false;
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (!sub) await this.resolveContextWindow();
      if (!sub && turn === 0) this.recheckedWindow = false;
      if (signal.aborted) throw signal.reason;
      if (!sub && this.queue.length) {
        for (const m of this.queue.splice(0)) { messages.push(m); ev('message', { message: m }); }
        this.emit('queued', { count: 0 });
      }
      if (!sub) this.deliverJobNotices(messages);
      // The user messaged this sub-agent while it worked (see messageSubagent).
      if (sub && inbox?.length) for (const m of inbox.splice(0)) { messages.push(m); ev('message', { message: m }); }
      if (!sub && cfg.autoCompact !== false) {
        const projected = Math.max(this.session.contextTokens || 0, estimateTokens(messages) + 4000);
        // Compact near the limit, but not again until the conversation has grown since the last
        // compaction: a summary that is itself over the threshold must not be re-summarized every turn.
        const grown = compactFloor == null || projected > compactFloor + Math.max(2000, this.contextWindow() * 0.1);
        if (projected > this.contextWindow() * (cfg.compactThreshold || 0.85) && grown) {
          if (await this.compact({ signal, midRun: true })) compactFloor = estimateTokens(messages) + 4000;
        }
      }
      const tools = this.allTools({ subagent: sub });
      const system = buildSystemPrompt({ cwd: this.session.cwd, chat: isChat(this.session), mode: this.session.mode, customInstructions: cfg.customInstructions, toolNames: tools.map((t) => t.name), mcpInstructions: this.mcpInstructions(tools), connectorPrompts: this.extraPrompts(tools), subagent: sub });
      const apiMessages = [{ role: 'system', content: system }, ...toApi(messages, { keepRaw: this.provider()?.type === 'anthropic' })];
      const assistantId = uid();
      if (!sub) this.status('Thinking…');
      ev('assistant:start', { id: assistantId });
      const provider = this.provider();
      let result;
      try {
        result = await streamChat(
          {
            provider,
            model: this.model(),
            messages: apiMessages,
            tools: this.toolSchemas(tools),
            temperature: cfg.temperature,
            maxTokens: cfg.maxTokens,
            reasoningEffort: this.session.reasoningEffort || cfg.reasoningEffort || 'default',
            extraBody: provider.extraBody,
            signal,
          },
          {
            onText: (t) => this.bufferDelta(ev, assistantId, 'text', t, sub),
            onReasoning: (t) => this.bufferDelta(ev, assistantId, 'reasoning', t, sub),
            onToolCallDelta: (i, tc) => this.bufferToolCalls(ev, assistantId, i, tc, sub),
            onRetry: ({ attempt, delay, error }) => { if (!sub) this.status(`Retrying (attempt ${attempt + 1}) in ${Math.round(delay / 1000)}s — ${error.slice(0, 80)}`); },
          }
        );
      } catch (err) {
        this.flushDeltas();
        if (!signal.aborted && this.looksLikeOversized(err, apiMessages)) {
          ev('assistant:end', { id: assistantId, message: { role: 'assistant', content: null, _id: assistantId } });
          if (sub) {
            // A sub-agent can't compact the user's conversation; cut its own old tool output once.
            if (!trimmedForOverflow && trimToolOutput(messages)) { trimmedForOverflow = true; continue; }
            throw err;
          }
          const before = estimateTokens(messages);
          const why = err.message.slice(0, 120);
          if (overflowTries >= MAX_OVERFLOW_RETRIES) throw new Error(`The conversation still doesn't fit the model's context window after compacting ${overflowTries} times (${why}). Try /compact with instructions to keep less, start a new session, or pick a model with a larger context window.`);
          overflowTries++;
          const windowBefore = this.contextWindow();
          const learned = models.learnFromError(provider, this.model(), err.message);
          if (learned) { this.onLearnedContext?.(provider.id, this.model(), learned.contextWindow); await this.resolveContextWindow(); }
          else if (overflowTries > 1 || models.isContextOverflow(err.message)) {
            // The limit is real but unreported: assume it's below what was just sent so the next compaction aims lower.
            const sent = Math.max(estimateTokens(apiMessages), this.session.contextTokens || 0);
            this.overflowCap = Math.max(4096, Math.floor(Math.min(this.contextWindow(), sent) * 0.75));
          }
          this.addNotice(`Request failed (${why})${learned ? ` — model limit is ${learned.contextWindow.toLocaleString()} tokens` : ''}. Compacting the conversation and retrying${overflowTries > 1 ? ' (second try)' : ''}.`, 'info');
          await this.compact({ signal, midRun: true });
          const after = estimateTokens(messages);
          compactFloor = after + 4000;
          // Retry only if something changed: the request got meaningfully smaller, or the limit is now known
          // to be lower (so the next pre-send check aims under it). Otherwise it would just fail the same way.
          if (after > before * 0.9 && this.contextWindow() >= windowBefore) throw new Error(`The conversation doesn't fit the model's context window, and compacting couldn't make it smaller (${why}). Start a new session or pick a model with a larger context window.`);
          continue;
        }
        if (signal.aborted && this.partial?.id === assistantId && (this.partial.text || this.partial.reasoning)) {
          const msg = { role: 'assistant', content: this.partial.text + '\n\n[interrupted]', _id: assistantId, _reasoning: this.partial.reasoning, _ts: Date.now() };
          messages.push(msg);
          ev('assistant:end', { id: assistantId, message: msg });
        }
        throw err;
      } finally {
        this.flushDeltas();
        this.partial = null;
      }

      // usage accounting
      const u = result.usage;
      if (u) {
        this.session.usage.input += u.prompt_tokens || 0;
        this.session.usage.output += u.completion_tokens || 0;
        this.session.usage.cached += u.prompt_tokens_details?.cached_tokens || 0;
      }
      this.session.usage.requests++;
      // A request larger than a limit learned from an old error went through: that limit is out of date
      // (the model was reloaded with more room, or the error was misread). Forget it and ask again.
      const tooSmall = this.ctxWindow && this.ctxSource !== 'override' && (u?.prompt_tokens || 0) > this.ctxWindow * 1.02;
      if (tooSmall && this.ctxSource === 'learned') this.onLearnedContext?.(provider.id, this.model(), null);
      // Ask the server again when the size on record is proven too small, or (once per turn) when it is a
      // "loaded with" size: before this reply the model may not have been loaded yet, so the server could
      // only estimate it.
      const loadedSize = !sub && !this.recheckedWindow && models.isDynamic(provider, this.model());
      if (tooSmall || loadedSize) {
        this.recheckedWindow = true;
        if (tooSmall) models.clearCache(provider.id);
        await this.resolveContextWindow({ fresh: true });
        // Still too small after asking: the server's own number is wrong. What just fit is the least it can be.
        if (tooSmall && this.ctxWindow && u.prompt_tokens > this.ctxWindow * 1.02 && this.ctxSource !== 'override') {
          this.provenFit = { key: `${provider.id}|${this.model()}`, tokens: u.prompt_tokens };
          this.session.contextWindow = this.contextWindow();
          this.emit('context', { contextWindow: this.contextWindow(), source: this.ctxSource });
        }
      }
      if (!sub) {
        this.session.contextTokens = u?.prompt_tokens ? u.prompt_tokens + (u.completion_tokens || 0) : estimateTokens(apiMessages) + Math.ceil((result.content.length + result.reasoning.length) / 3.6);
      }
      this.emit('usage', { usage: this.session.usage, contextTokens: this.session.contextTokens, contextWindow: this.contextWindow() });

      this.healToolCalls(result, tools);
      // Some servers reuse ids like "call_0" every turn; ids must be unique per conversation.
      const usedIds = new Set(messages.flatMap((m) => (m.tool_calls || []).map((t) => t.id)));
      for (const tc of result.toolCalls) {
        if (!tc.id || usedIds.has(tc.id)) tc.id = `call_${uid()}`;
        usedIds.add(tc.id);
      }
      const msg = { role: 'assistant', content: result.content || null, _id: assistantId, _ts: Date.now(), _model: result.model || this.model() };
      if (result.reasoning) msg._reasoning = result.reasoning;
      if (result.raw) msg._anthropic = result.raw; // replayed verbatim on later turns (thinking signatures)
      if (result.toolCalls.length) msg.tool_calls = result.toolCalls;
      messages.push(msg);
      ev('assistant:end', { id: assistantId, message: msg });
      if (!sub) this.persist();
      finalText = result.content || finalText;

      if (!result.toolCalls.length) {
        if (result.finishReason === 'length') {
          messages.push({ role: 'user', content: 'Your response was cut off by the output token limit. Continue exactly where you left off.', _id: uid(), _hidden: true, _ts: Date.now() });
          continue;
        }
        if (!sub && this.queue.length) continue;
        if (sub && inbox?.length) continue;
        // Models often finish the work but forget the final todo_write. Remind once per run.
        const open = !sub && (this.session.todos || []).filter((t) => t.status === 'pending' || t.status === 'in_progress');
        if (open && open.length && !todoNudged && this.todosTouched && this.session.mode !== 'plan') {
          todoNudged = true;
          messages.push({
            role: 'user',
            _hidden: true, _id: uid(), _ts: Date.now(),
            content: `[System reminder] Your todo list still has ${open.length} unfinished item(s):\n${open.map((t) => `- [${t.status}] ${t.content}`).join('\n')}\n\nIf these are done, call todo_write now to mark them completed, then reply with nothing further. If work remains, continue it. If you stopped on purpose (e.g. you need the user's input), update the list to reflect that and reply with nothing further. Do not repeat your previous answer.`,
          });
          continue;
        }
        return finalText;
      }

      const stop = await this.executeToolCalls(result.toolCalls, tools, messages, { signal, ev, sub });
      // A tool that writes the reply itself (deep_research): show its text as the answer and end the
      // turn, so the model doesn't have to repeat a long report. Alongside other calls, hand it to the model.
      const finals = messages.slice(-result.toolCalls.length).filter((m) => m.role === 'tool' && m._final);
      for (const m of finals) {
        const text = m._final;
        delete m._final;
        if (sub || result.toolCalls.length > 1) { m.content = text; continue; }
        const id = uid();
        const reply = { role: 'assistant', content: text, _id: id, _ts: Date.now(), _model: this.model() };
        ev('assistant:start', { id });
        messages.push(reply);
        ev('assistant:end', { id, message: reply });
        this.persist();
        return text;
      }
      if (!sub && !stop) this.nudgeStaleTodos(messages, result.toolCalls);
      if (!sub) this.persist();
      if (stop) return finalText;
    }
    throw new Error(`Stopped after ${MAX_TURNS} turns.`);
  }

  bufferDelta(ev, id, kind, text, sub) {
    if (sub) return; // sub-agents don't stream text to UI
    if (!this.partial || this.partial.id !== id) this.partial = { id, text: '', reasoning: '' };
    this.partial[kind] += text;
    if (!this.deltaBuf || this.deltaBuf.id !== id) { this.flushDeltas(); this.deltaBuf = { id, text: '', reasoning: '', ev }; }
    this.deltaBuf[kind] += text;
    if (kind === 'text') this.status('Writing the reply…');
    else this.status('Reasoning…');
    if (!this.deltaTimer) this.deltaTimer = setTimeout(() => this.flushDeltas(), 24);
  }

  bufferToolCalls(ev, id, i, tc, sub) {
    if (sub) return;
    // Name the file or command only once its value has fully arrived, so the line doesn't spell it out letter by letter.
    const raw = tc.function.arguments || '';
    const seen = Object.fromEntries(Object.entries(partialFields(raw)).filter(([, v]) => typeof v !== 'string' || raw.includes(JSON.stringify(v))));
    this.status(`${describeActivity(tc.function.name, seen)}…`);
    if (!this.deltaBuf || this.deltaBuf.id !== id) { this.flushDeltas(); this.deltaBuf = { id, text: '', reasoning: '', ev }; }
    (this.deltaBuf.tools ||= {})[i] = { id: tc.id, name: tc.function.name, argsLength: tc.function.arguments.length, fields: partialFields(tc.function.arguments) };
    if (!this.deltaTimer) this.deltaTimer = setTimeout(() => this.flushDeltas(), 24);
  }

  flushDeltas() {
    clearTimeout(this.deltaTimer);
    this.deltaTimer = null;
    const b = this.deltaBuf;
    if (!b) return;
    this.deltaBuf = null;
    if (b.text || b.reasoning || b.tools) b.ev('assistant:delta', { id: b.id, text: b.text, reasoning: b.reasoning, tools: b.tools });
  }

  /**
   * Self-healing, part 1: repair tool calls before they are stored or run.
   * Recovers calls written as text, fixes names, JSON and argument shapes, and
   * stores the corrected call so the history shows the model the right format.
   */
  healToolCalls(result, tools) {
    const names = tools.map((t) => t.name);
    const byName = new Map(tools.map((t) => [t.name, t]));
    if (!result.toolCalls.length && result.content && names.length) {
      const found = repair.extractTextToolCalls(result.content, names);
      if (found) {
        result.content = found.text;
        result.toolCalls = found.calls.map((c) => ({ id: '', type: 'function', function: { name: c.name, arguments: c.arguments }, _repairs: ['tool call recovered from message text'] }));
        if (result.finishReason === 'stop') result.finishReason = 'tool_calls';
      }
    }
    for (const tc of result.toolCalls) {
      const fixes = tc._repairs || [];
      const named = repair.resolveToolName(tc.function.name, names);
      if (named?.fix) { fixes.push(named.fix); tc.function.name = named.name; }
      let args;
      try {
        const r = repair.repairJson(tc.function.arguments);
        // Closing brackets on a response cut off by the token limit would run a partial call (e.g. half a file).
        if (r.closed && result.finishReason === 'length') throw new Error('truncated');
        args = r.value;
        fixes.push(...r.fixes);
      } catch {
        tc._broken = { truncated: result.finishReason === 'length', chars: tc.function.arguments.length, preview: tc.function.arguments.slice(0, 300) };
        tc.function.arguments = '{}';
        continue;
      }
      const tool = byName.get(tc.function.name);
      if (tool) { const c = repair.coerceArgs(args, tool.parameters); args = c.args; fixes.push(...c.fixes); }
      if (fixes.length) { tc.function.arguments = JSON.stringify(args); tc._repairs = fixes; }
    }
  }

  /** Execute tool calls; consecutive concurrency-safe calls run in parallel. Returns true if the loop should stop. */
  async executeToolCalls(toolCalls, tools, messages, { signal, ev, sub }) {
    const byName = new Map(tools.map((t) => [t.name, t]));
    const results = new Array(toolCalls.length);
    let stop = false;
    const safe = (tc) => { const t = byName.get(tc.function.name); return t && (t.kind === 'read' || t.name === 'task' || t.name === 'todo_write'); };
    let i = 0;
    while (i < toolCalls.length) {
      if (signal.aborted || stop) break;
      if (safe(toolCalls[i])) {
        const batch = [];
        while (i < toolCalls.length && safe(toolCalls[i])) batch.push(i++);
        await Promise.all(batch.map(async (k) => { results[k] = await this.executeOne(toolCalls[k], byName, { signal, ev, sub }); }));
      } else {
        const r = await this.executeOne(toolCalls[i], byName, { signal, ev, sub });
        results[i] = r;
        i++;
        if (r._stop) stop = true;
      }
    }
    for (let k = 0; k < toolCalls.length; k++) {
      let r = results[k];
      if (!r) {
        r = { role: 'tool', tool_call_id: toolCalls[k].id, content: signal.aborted ? 'Interrupted by user.' : 'Skipped: a previous tool call in this batch was rejected by the user.', _status: 'cancelled', _id: uid() };
        ev('tool:result', { toolCallId: toolCalls[k].id, message: r });
      }
      delete r._stop;
      messages.push(r);
    }
    if (signal.aborted) throw signal.reason || new Error('Interrupted');
    return stop;
  }

  async executeOne(tc, byName, { signal, ev, sub }) {
    const name = tc.function.name;
    const tool = byName.get(name);
    const base = { role: 'tool', tool_call_id: tc.id, _id: uid(), _ts: Date.now() };
    const finish = (content, extra = {}) => {
      const msg = { ...base, content, ...extra };
      ev('tool:result', { toolCallId: tc.id, message: msg });
      return msg;
    };
    if (tc._repairs) base._repairs = tc._repairs;
    if (!tool) return finish(this.failureNote(name, `Error: unknown tool "${name}". Available tools: ${[...byName.keys()].join(', ')}. Call one of these by its exact name.`), { _status: 'error' });
    if (tc._broken) {
      const maxTok = this.getConfig().maxTokens;
      return finish(tc._broken.truncated
        ? `Error: this ${name} call was cut off because your response hit the output token limit${maxTok ? ` (${maxTok} tokens)` : ''}, so its arguments (${tc._broken.chars} chars) were incomplete JSON. Nothing was executed. Split large content into smaller steps: e.g. write_file with the first part, then write_file with append=true for each further part (keep each call well under the limit).`
        : `Error: the arguments for ${name} were not valid JSON (${tc._broken.chars} chars, starting: ${tc._broken.preview.slice(0, 120)}). Nothing was executed. Retry with valid JSON arguments.`, { _status: 'error', _meta: { broken: true } });
    }
    let args;
    try { args = parseArgs(tc.function.arguments); } catch (e) { return finish(`Error: ${e.message}`, { _status: 'error' }); }
    const invalid = repair.validateArgs(args, tool);
    if (invalid) return finish(this.failureNote(name, `Error: invalid arguments for ${name}: ${invalid} Nothing was executed; call it again with corrected arguments.`), { _status: 'error', _meta: { invalid: true } });

    // Permission check
    let site;
    if (tool.kind === 'browse' && tool.site) { try { site = tool.site(args) || undefined; } catch {} }
    const decision = permissions.decide({ mode: this.session.mode, tool, args, cwd: this.session.cwd, sessionRules: this.session.rules, site });
    if (decision === 'deny') {
      return finish(`Permission denied: ${name} is not allowed in ${this.session.mode} mode. ${this.session.mode === 'plan' ? 'Present your plan to the user instead.' : ''}`, { _status: 'denied' });
    }
    if (decision === 'ask') {
      ev('tool:status', { toolCallId: tc.id, status: 'awaiting-approval' });
      if (!sub) this.status('Waiting for your approval…');
      let preview = null;
      if (tool.preview) { try { preview = await tool.preview(args, this.ctx(signal)); } catch (e) { preview = { error: e.message }; } }
      const ans = await this.requestPermission({ toolCallId: tc.id, tool: name, kind: tool.kind, args, summary: tool.summarize ? tool.summarize(args) : '', preview, suggestion: permissions.suggestRule(name, args, site), site, signal });
      if (signal.aborted) return null;
      // A send is approved one at a time: never turn it into a standing rule or a mode change.
      if ((tool.kind === 'send' || tool.kind === 'schedule') && (ans.decision === 'always' || ans.decision === 'allowMode')) ans.decision = 'allow';
      if (ans.decision === 'always') {
        this.session.rules.push(ans.rule || permissions.suggestRule(name, args, site));
        this.emit('rules', { rules: this.session.rules });
      } else if (ans.decision === 'allowMode' && tool.kind === 'browse') {
        this.session.rules.push(permissions.suggestRule(name, args, site));
        this.emit('rules', { rules: this.session.rules });
      } else if (ans.decision === 'allowMode') {
        this.session.mode = 'acceptEdits';
        this.emit('mode', { mode: 'acceptEdits' });
      } else if (ans.decision !== 'allow') {
        const fb = ans.feedback?.trim();
        const msg = finish(fb ? `The user rejected this tool call with feedback: ${fb}` : 'The user rejected this tool call. Stop and wait for the user to tell you how to proceed.', { _status: 'denied' });
        if (!fb) msg._stop = true;
        return msg;
      }
    }

    // The folder can go away mid-run: say so plainly instead of each tool failing with ENOENT.
    if (!folderExists(this.session.cwd)) {
      return finish(`Error: ${missingFolderMessage(this.session.cwd)} Nothing was executed. Stop and tell the user.`, { _status: 'error' });
    }
    if (!sub) this.status(`${describeActivity(name, args)}…`);
    ev('tool:status', { toolCallId: tc.id, status: 'running', startedAt: Date.now() });
    const ctx = this.ctx(signal, (chunk) => ev('tool:progress', { toolCallId: tc.id, chunk }), tc.id, ev);
    const started = Date.now();
    // Self-healing, part 2: retry transient failures of side-effect-free tools before involving the model.
    const retryable = tool.kind === 'read' || tool.kind === 'network';
    const delays = [500, 1500];
    let retries = 0;
    for (;;) {
      let r, err;
      try { r = await tool.run(args, ctx); } catch (e) { err = e; }
      if (signal.aborted) return null;
      const failure = err ? String(err.message || err) : r.isError ? String(r.content) : null;
      if (failure && retryable && retries < delays.length && repair.isTransient(failure)) {
        ctx.progress?.(`\n[retrying after transient error: ${failure.split('\n')[0].slice(0, 160)}]\n`);
        await new Promise((res) => setTimeout(res, delays[retries++]));
        if (signal.aborted) return null;
        continue;
      }
      const extra = { _ms: Date.now() - started };
      if (retries) extra._retries = retries;
      if (err) return finish(this.failureNote(name, `Error: ${failure}`), { ...extra, _status: 'error' });
      extra._status = r.status || (r.isError ? 'error' : 'done');
      if (r.meta) extra._meta = r.meta;
      if (r.image) extra._image = r.image;
      if (r.final && !r.isError) extra._final = r.final;
      let content = r.content;
      if (r.isError) content = this.failureNote(name, content);
      else this.failures?.delete(name);
      if (tc._repairs && !r.isError) content += `\n\n(Note: this call was auto-corrected — ${tc._repairs.join('; ')}. Use the exact tool name, parameter names and JSON format next time.)`;
      return finish(content, extra);
    }
  }

  /**
   * Self-healing, part 3: on repeated identical failures, tell the model to change approach
   * instead of looping on the same broken call.
   */
  failureNote(name, text) {
    const key = `${name}:${String(text).split('\n')[0].replace(/\d+/g, '#').slice(0, 160)}`;
    this.failures ||= new Map();
    const prev = this.failures.get(name);
    const n = prev?.key === key ? prev.n + 1 : 1;
    this.failures.set(name, { key, n });
    if (n < 2) return text;
    return `${text}\n\n[This exact error has now happened ${n} times in a row. Do not repeat the same call. ${n >= 3 ? 'Stop and take a different approach: re-read the relevant file or docs, check your assumptions, try another tool, or ask the user for help.' : 'Change something meaningful before retrying (re-read the file, fix the arguments, or try another way).'}]`;
  }

  ctx(signal, progress, toolCallId, ev) {
    return {
      cwd: this.session.cwd,
      signal,
      progress,
      toolCallId,
      fileState: this.fileState,
      shells: this.shells,
      jobs: this.jobs,
      env: this.getConfig().env || {},
      getTodos: () => this.session.todos || [],
      setTodos: (todos) => { this.session.todos = todos; this.todosTouched = true; this.turnsSinceTodo = 0; this.emit('todos', { todos }); },
      trackChange: (abs, original, d) => {
        // Per-message checkpoint: the file's content before the first change made in response to that message.
        const cpId = this.checkpointId();
        if (cpId) {
          const cps = (this.session.checkpoints ||= {});
          const cp = (cps[cpId] ||= {});
          if (!(abs in cp)) cp[abs] = original != null && original.length > 5_000_000 ? { skip: true } : { c: original ?? null };
        }
        const c = this.session.changes;
        if (!c[abs]) c[abs] = { original: original != null && original.length > 5_000_000 ? undefined : original, added: 0, removed: 0 };
        c[abs].added += d.added;
        c[abs].removed += d.removed;
        this.emit('changes', { changes: this.changesSummary() });
      },
      ev,
    };
  }

  changesSummary() {
    return Object.entries(this.session.changes).map(([path, c]) => ({ path, added: c.added, removed: c.removed, created: c.original === null, revertible: c.original !== undefined }));
  }

  /** The id of the latest real user message (the turn that file changes belong to). */
  checkpointId() {
    const m = this.session.messages;
    for (let i = m.length - 1; i >= 0; i--) {
      const x = m[i];
      if (x.role === 'user' && !x._ui && !x._hidden && !x._summary) return x._id;
    }
    return null;
  }

  /** Files that rewinding to before `msgId` would restore, with the content to restore. */
  rewindPlan(msgId) {
    const idx = this.session.messages.findIndex((m) => m._id === msgId);
    if (idx === -1) throw new Error('Message not found (it may have been compacted away).');
    const later = new Set(this.session.messages.slice(idx).map((m) => m._id));
    const plan = new Map();
    const cps = this.session.checkpoints || {};
    // Walk checkpoints in message order; the earliest snapshot at/after msgId is the pre-message state.
    for (const m of this.session.messages.slice(idx)) {
      const cp = later.has(m._id) && cps[m._id];
      if (!cp) continue;
      for (const [abs, snap] of Object.entries(cp)) if (!plan.has(abs)) plan.set(abs, snap);
    }
    return { idx, plan };
  }

  rewindInfo(msgId) {
    const { idx, plan } = this.rewindPlan(msgId);
    return {
      messagesRemoved: this.session.messages.length - idx,
      files: [...plan.entries()].map(([path, snap]) => ({ path, restorable: !snap.skip, created: snap.c === null })),
    };
  }

  /**
   * Rewind to just before a user message.
   * @param {{conversation?: boolean, code?: boolean}} opts
   */
  async rewind(msgId, { conversation = true, code = true } = {}) {
    if (this.running) throw new Error('Stop the agent before rewinding.');
    const { idx, plan } = this.rewindPlan(msgId);
    const target = this.session.messages[idx];
    const restored = [], skipped = [];
    if (code) {
      for (const [abs, snap] of plan) {
        if (snap.skip) { skipped.push(abs); continue; }
        if (snap.c === null) await fs.rm(abs, { force: true });
        else { await fs.mkdir(require('path').dirname(abs), { recursive: true }); await fs.writeFile(abs, snap.c); }
        restored.push(abs);
        this.fileState.delete(abs);
        // Keep the session-wide change list honest.
        const ch = this.session.changes[abs];
        if (ch && ch.original !== undefined && ch.original === snap.c) delete this.session.changes[abs];
      }
      const cps = this.session.checkpoints || {};
      for (const m of this.session.messages.slice(idx)) delete cps[m._id];
      this.emit('changes', { changes: this.changesSummary() });
    }
    if (conversation) {
      this.session.messages.splice(idx);
      this.session.contextTokens = estimateTokens(this.session.messages);
      this.fileState.clear();
    } else if (restored.length) {
      this.session.messages.push({ role: 'user', content: `[System note] The user restored these files to their state before an earlier message: ${restored.join(', ')}. Re-read them before editing.`, _hidden: true, _id: uid() });
    }
    this.session.updatedAt = Date.now();
    this.persist();
    return { message: target, restored, skipped, messages: this.session.messages, contextTokens: this.session.contextTokens };
  }

  async revertChanges(paths) {
    const reverted = [];
    for (const p of paths || Object.keys(this.session.changes)) {
      const c = this.session.changes[p];
      if (!c || c.original === undefined) continue;
      if (c.original === null) await fs.rm(p, { force: true });
      else await fs.writeFile(p, c.original);
      this.fileState.delete(p);
      delete this.session.changes[p];
      reverted.push(p);
    }
    this.emit('changes', { changes: this.changesSummary() });
    if (reverted.length) {
      this.addNotice(`Reverted ${reverted.length} file(s) to their original state.`, 'info');
      this.session.messages.push({ role: 'user', content: `[System note] The user reverted your changes to: ${reverted.join(', ')}. These files are back to their original content.`, _hidden: true, _id: uid() });
    }
    this.persist();
    return reverted;
  }

  // ---------------------------------------------------------------- subagent

  taskTool() {
    const agent = this;
    return {
      name: 'task',
      kind: 'meta',
      description:
        'Launch a sub-agent with its own fresh context to autonomously handle a focused, multi-step task (e.g. broad codebase research, finding all usages of something, investigating a bug in parallel). It has the same tools except task. Provide a detailed, self-contained prompt; it returns a single final report. Launch several in parallel for independent work.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'Short (3-5 word) label for the task' },
          prompt: { type: 'string', description: 'Detailed instructions for the sub-agent, including what to return' },
          run_in_background: { type: 'boolean', description: 'Start it in the background and return immediately with a task id. You keep working (or finish your turn); you are notified with its report when it finishes. Use task_output to check on it or wait for it, task_cancel to stop it.' },
        },
        required: ['description', 'prompt'],
      },
      summarize: (a) => a.description,
      async run(args, ctx) {
        if (args.run_in_background) return agent.startBackgroundTask(args, ctx);
        // A foreground sub-agent is also a job, so the user can stop just this one (the main agent keeps going).
        const ac = new AbortController();
        const onMainAbort = () => ac.abort(ctx.signal.reason);
        ctx.signal?.addEventListener('abort', onMainAbort, { once: true });
        const msgs = [{ role: 'user', content: args.prompt, _id: uid() }];
        const job = agent.jobs.start({ kind: 'agent', label: args.description, detail: args.prompt, toolCallId: ctx.toolCallId, foreground: true, cancel: () => ac.abort(new Error('Stopped by the user')), ...agent.jobModel(), messages: msgs });
        agent.trackSubagent(job);
        let steps = 0;
        const onEvent = (type, p) => {
          if (type === 'tool:status' && p.status === 'running') {
            const tc = msgs.flatMap((m) => m.tool_calls || []).find((t) => t.id === p.toolCallId);
            if (tc) {
              steps++;
              let summary = '';
              try { const t = agent.allTools({ subagent: true }).find((x) => x.name === tc.function.name); summary = t?.summarize?.(parseArgs(tc.function.arguments)) || ''; } catch {}
              ctx.progress(`${tc.function.name}  ${String(summary).slice(0, 140)}\n`);
              agent.jobs.progress(job.id, `${tc.function.name}  ${String(summary).slice(0, 140)}`, { step: true });
            }
          }
          if (type === 'tool:status' && p.status === 'awaiting-approval') agent.emit('tool:status', { toolCallId: ctx.toolCallId, status: 'awaiting-approval' });
        };
        try {
          const text = await agent.loop(msgs, { signal: ac.signal, depth: 1, onEvent, inbox: job.inbox });
          agent.jobs.finish(job.id, { status: 'done', result: text });
          return { content: text || '(sub-agent returned no text)', meta: { steps } };
        } catch (e) {
          if (ctx.signal?.aborted) { agent.jobs.cancel(job.id); throw e; } // the whole run was interrupted
          if (job.status === 'cancelled') { // stopped, or deleted (then it is no longer in the list)
            const done = job.progress;
            return { content: `The user stopped this sub-agent before it finished (after ${steps} steps). It produced no report.${done.length ? ` Steps it had taken:\n${done.join('\n')}` : ''}\nDon't restart it unless the user asks; continue without it or ask the user.`, status: 'cancelled', meta: { steps, stopped: true } };
          }
          agent.jobs.finish(job.id, { status: 'failed', result: String(e.message || e) });
          throw e;
        } finally {
          ctx.signal?.removeEventListener('abort', onMainAbort);
        }
      },
    };
  }

  // ---------------------------------------------------------------- sub-agents on the session

  /** Records a sub-agent on the session, so the sidebar lists it under this session (see subagents.js). */
  trackSubagent(job, { background = false } = {}) {
    const rec = subagents.record(this.session, job, { background });
    this.liveSubs.set(rec.id, job);
    this.persist();
    this.emit('jobs', { jobs: this.jobs.list(), subagents: this.subagentList() });
    return rec;
  }

  /** Copies live jobs' status onto their records; saves when something changed. */
  syncSubagents() {
    let changed = false;
    for (const [id, job] of this.liveSubs) {
      const rec = (this.session.subagents || []).find((r) => r.id === id);
      if (!rec) { this.liveSubs.delete(id); continue; }
      if (subagents.sync(rec, job)) changed = true;
      if (job.status !== 'running') {
        // Messages the user sent it that it never got to stay in its transcript.
        if (job.inbox?.length) { job.messages?.push(...job.inbox.splice(0)); changed = true; }
        this.liveSubs.delete(id);
      }
      else changed = true; // its transcript grows as it works
    }
    if (changed && !this.disposed) this.persist();
  }

  subagentList() { return subagents.summaries(this.session.subagents, this.liveSubs); }

  /** This process's job for a sub-agent record, if it has one (ids restart after a relaunch, so match the transcript). */
  subagentJob(rec) {
    const job = rec?.jobId && this.jobs.get(rec.jobId);
    return job && job.messages === rec.messages ? job : null;
  }

  /** Stops a sub-agent if it is working. Returns false if it wasn't. */
  stopSubagent(subId) {
    const rec = (this.session.subagents || []).find((r) => r.id === subId);
    const job = this.subagentJob(rec);
    return job?.status === 'running' ? this.jobs.cancel(job.id) : false;
  }

  /** Deletes sub-agents (stopping any that are working) with their transcripts and background-task entries. */
  removeSubagents(ids) {
    const want = new Set(ids);
    const gone = (this.session.subagents || []).filter((r) => want.has(r.id));
    if (!gone.length) return 0;
    for (const rec of gone) {
      const job = this.subagentJob(rec);
      if (job?.status === 'running') this.jobs.cancel(job.id);
      this.liveSubs.delete(rec.id);
      if (job) this.jobs.remove(job.id);
    }
    this.session.subagents = this.session.subagents.filter((r) => !want.has(r.id));
    this.persist();
    this.emit('jobs', { jobs: this.jobs.list(), subagents: this.subagentList() });
    return gone.length;
  }

  removeSubagent(subId) { return this.removeSubagents([subId]) > 0; }

  /** Deletes the sub-agents that have stopped working. Returns how many. */
  clearFinishedSubagents() {
    const live = this.subagentList().filter((r) => r.status !== 'running').map((r) => r.id);
    return this.removeSubagents(live);
  }

  renameSubagent(subId, label) {
    const name = String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!name) throw new Error('A sub-agent needs a name.');
    const rec = (this.session.subagents || []).find((r) => r.id === subId);
    if (!rec) throw new Error('That sub-agent is no longer on this session.');
    rec.label = name;
    const job = this.subagentJob(rec);
    if (job) { job.label = name; this.jobs.changed(true); }
    this.persist();
    this.emit('jobs', { jobs: this.jobs.list(), subagents: this.subagentList() });
    return true;
  }

  /**
   * The user typed a message to one of this session's sub-agents (from its view in the sidebar).
   * A running sub-agent gets it at its next step. A finished (or stopped, or cut off by a restart)
   * one picks its own conversation back up with the message, as a background job; when it replies,
   * the parent session gets a notice, and the reply is handed to the main agent on its next step
   * (see subagentReplied). Returns { queued } or { resumed }.
   */
  messageSubagent(subId, text) {
    const content = String(text ?? '').trim();
    if (!content) throw new Error('Type a message first.');
    const rec = (this.session.subagents || []).find((r) => r.id === subId);
    if (!rec) throw new Error('That sub-agent is no longer on this session.');
    const msg = { role: 'user', content, _id: uid(), _ts: Date.now(), _fromUser: true };
    const live = this.liveSubs.get(subId);
    if (live && live.status === 'running') {
      (live.inbox ||= []).push(msg);
      this.jobs.changed(true);
      return { queued: live.inbox.length };
    }
    const msgs = (rec.messages ||= []);
    msgs.push(msg);
    const ac = new AbortController();
    // It carries on as the same job (same id, task card and step count), so the background tasks
    // list keeps one entry per sub-agent. After a restart the old job is gone and it gets a new one.
    const prev = this.jobs.get(rec.jobId);
    const same = prev && prev.status !== 'running' && prev.messages === msgs;
    // direct: its reply goes to the user's view and back to the parent as a notice.
    const job = this.jobs.start({
      kind: 'agent', label: rec.label, detail: content, cancel: () => ac.abort(new Error('Stopped by the user')), ...this.jobModel(), messages: msgs, direct: subId,
      ...(same ? { id: prev.id, toolCallId: prev.toolCallId, foreground: prev.foreground, steps: prev.steps } : {}),
    });
    Object.assign(rec, { jobId: job.id, status: 'running', ended: null, result: null, model: job.model || rec.model });
    this.liveSubs.set(subId, job);
    this.persist();
    this.emit('jobs', { jobs: this.jobs.list(), subagents: this.subagentList() });
    const onEvent = (type, p) => {
      if (type !== 'tool:status' || p.status !== 'running') return;
      const tc = msgs.flatMap((m) => m.tool_calls || []).find((t) => t.id === p.toolCallId);
      if (!tc) return;
      let summary = '';
      try { summary = this.allTools({ subagent: true }).find((x) => x.name === tc.function.name)?.summarize?.(parseArgs(tc.function.arguments)) || ''; } catch {}
      this.jobs.progress(job.id, `${tc.function.name}  ${String(summary).slice(0, 140)}`, { step: true });
    };
    job.finished = (async () => {
      try {
        if (!folderExists(this.session.cwd)) throw new Error(missingFolderMessage(this.session.cwd));
        const out = await this.loop(msgs, { signal: ac.signal, depth: 1, onEvent, inbox: job.inbox });
        this.jobs.finish(job.id, { status: 'done', result: out || '(the sub-agent returned no text)' });
      } catch (e) {
        if (!ac.signal.aborted) this.jobs.finish(job.id, { status: 'failed', result: `Error: ${e.message || e}` });
      }
    })();
    return { resumed: job.id };
  }

  /**
   * A sub-agent the user messaged directly has replied. The parent session shows a notice; the
   * main agent learns of the exchange on its next step (now, if it is mid-run), without being
   * started just for this: the user was talking to the sub-agent, not to it.
   */
  subagentReplied(job) {
    job.notified = true;
    const rec = (this.session.subagents || []).find((r) => r.id === job.direct);
    const label = rec?.label || job.label;
    const asked = textOfContent([...(job.messages || [])].reverse().find((m) => m._fromUser)?.content || job.detail);
    const reply = String(job.result || '');
    const first = reply.replace(/[*_`]{1,3}|^#+\s*/gm, '').replace(/\s+/g, ' ').trim(); // a one-line preview, without markdown marks
    this.addNotice(job.status === 'done'
      ? `Sub-agent “${label}” replied to your message: ${first.length > 200 ? `${first.slice(0, 200)}…` : first || '(no text)'}`
      : `Sub-agent “${label}” ${job.status === 'failed' ? 'failed' : 'stopped'} while answering your message.${job.status === 'failed' ? ` ${first.slice(0, 200)}` : ''}`, job.status === 'failed' ? 'error' : 'info');
    const note = {
      role: 'user', _hidden: true, _id: uid(), _ts: Date.now(),
      content: `[Automatic notification, not a message to you] The user messaged your sub-agent “${label}” directly from its transcript view.\n\nThey wrote:\n${asked.slice(0, 4000)}\n\nThe sub-agent ${job.status === 'done' ? 'replied' : `ended (${job.status})`}:\n${reply.length > 20000 ? `${reply.slice(0, 20000)}\n…[truncated]` : reply || '(no text)'}\n\nTake this into account from now on. Don't act on it unless the user asks you to.`,
    };
    if (this.running) (this.subReplies ||= []).push(note); // delivered at the next step (see deliverJobNotices)
    else this.session.messages.push(note);
    this.persist();
  }

  // ---------------------------------------------------------------- background jobs

  jobModel() {
    let model = '', provider = '';
    try { model = this.model() || ''; provider = this.provider()?.name || ''; } catch {}
    return { model, provider };
  }

  /** A job's full detail for the background tasks view: its brief, report and (for sub-agents) transcript. */
  jobDetail(id) {
    const j = this.jobs.get(id);
    if (!j) return null;
    const base = this.jobs.list().find((x) => x.id === id);
    const tools = this.allTools({ subagent: true });
    const cut = (t, n) => (t.length > n ? `${t.slice(0, n)}\n…[${t.length - n} more characters]` : t);
    const results = new Map();
    for (const m of j.messages || []) if (m.role === 'tool') results.set(m.tool_call_id, m);
    const transcript = [];
    for (const m of (j.messages || []).slice(1)) {
      if (m.role === 'user' && !m._hidden) transcript.push({ role: 'user', text: cut(textOfContent(m.content), 20000) });
      else if (m.role === 'assistant') {
        transcript.push({
          role: 'assistant',
          text: textOfContent(m.content) || '',
          reasoning: m._reasoning || '',
          tools: (m.tool_calls || []).map((tc) => {
            let args = {};
            try { args = parseArgs(tc.function.arguments); } catch { args = { _raw: String(tc.function.arguments || '') }; }
            let summary = '';
            try { summary = tools.find((t) => t.name === tc.function.name)?.summarize?.(args) || ''; } catch {}
            const r = results.get(tc.id);
            return { name: tc.function.name, summary: String(summary).slice(0, 200), args: cut(JSON.stringify(args, null, 2), 6000), result: r ? cut(textOfContent(r.content), 12000) : null, status: r ? r._status || (r._error ? 'error' : 'done') : (j.status === 'running' ? 'running' : 'none') };
          }),
        });
      }
    }
    // The final reply is the report, shown on its own.
    const last = transcript.at(-1);
    if (j.status === 'done' && last?.role === 'assistant' && !last.tools.length && last.text.trim() === String(j.result || '').trim()) {
      if (last.reasoning) last.text = ''; else transcript.pop();
    }
    return { ...base, detail: j.detail, result: j.result, progress: j.progress, transcript };
  }

  /** Runs a sub-agent detached from the current turn; it reports back when it finishes. */
  startBackgroundTask(args, ctx = {}) {
    const ac = new AbortController();
    const msgs = [{ role: 'user', content: args.prompt, _id: uid() }];
    const job = this.jobs.start({ kind: 'agent', label: args.description, detail: args.prompt, toolCallId: ctx.toolCallId, cancel: () => ac.abort(new Error('Cancelled')), ...this.jobModel(), messages: msgs });
    this.trackSubagent(job, { background: true });
    const onEvent = (type, p) => {
      if (type !== 'tool:status' || p.status !== 'running') return;
      const tc = msgs.flatMap((m) => m.tool_calls || []).find((t) => t.id === p.toolCallId);
      if (!tc) return;
      let summary = '';
      try { summary = this.allTools({ subagent: true }).find((x) => x.name === tc.function.name)?.summarize?.(parseArgs(tc.function.arguments)) || ''; } catch {}
      this.jobs.progress(job.id, `${tc.function.name}  ${String(summary).slice(0, 140)}`, { step: true });
    };
    (async () => {
      try {
        const text = await this.loop(msgs, { signal: ac.signal, depth: 1, onEvent, inbox: job.inbox });
        this.jobs.finish(job.id, { status: 'done', result: text || '(the sub-agent returned no text)' });
      } catch (e) {
        if (!ac.signal.aborted) this.jobs.finish(job.id, { status: 'failed', result: `Error: ${e.message || e}` });
      }
    })();
    return {
      content: `Started background task ${job.id} ("${job.label}"). It runs on its own: keep working on other things or finish your turn. You'll be notified with its report when it finishes; use task_output with task_id="${job.id}" to check progress or wait for it, and task_cancel to stop it.`,
      meta: { jobId: job.id, background: true },
    };
  }

  /** A background job finished on its own: tell the model now (if working) or resume it (if idle). */
  onJobFinished(job) {
    if (job.direct) return this.subagentReplied(job);
    if (job.notified) return;
    this.jobNotices.push(job);
    if (this.running) return; // delivered at the next step of the current run
    const cfg = this.getConfig();
    if (cfg.backgroundResume === false) return; // delivered with the user's next message
    this.addNotice(`Background ${job.kind === 'agent' ? 'task' : 'command'} “${job.label}” ${job.status === 'done' ? 'finished' : job.status}. Operator is following up.`, 'info');
    this.run();
  }

  /** Adds pending job notifications to the conversation as hidden messages. */
  deliverJobNotices(messages) {
    if (this.subReplies?.length) messages.push(...this.subReplies.splice(0));
    const pending = this.jobNotices.splice(0).filter((j) => !j.notified);
    if (!pending.length) return;
    for (const j of pending) j.notified = true;
    messages.push({
      role: 'user', _hidden: true, _id: uid(), _ts: Date.now(),
      content: `[Background ${pending.length === 1 ? 'job' : 'jobs'} finished — automatic notification, not a message from the user]\n\n${pending.map((j) => describeJob(j, { full: true })).join('\n\n---\n\n')}\n\nContinue with whatever this unblocks. If you were waiting on it to answer the user, answer now.`,
    });
  }

  jobTools() {
    const agent = this;
    return [
      {
        name: 'task_output',
        kind: 'read',
        description: 'Check background jobs (sub-agents started with task run_in_background, and background shells). Without task_id, lists all jobs. With task_id, returns its status, latest progress and, when finished, its report or output. Set wait_seconds to wait for it to finish (up to 300).',
        parameters: { type: 'object', properties: { task_id: { type: 'string' }, wait_seconds: { type: 'integer', description: 'Wait up to this long for the job to finish (max 300)' } } },
        summarize: (a) => a.task_id || 'all jobs',
        async run(args, ctx) {
          if (!args.task_id) {
            const all = agent.jobs.list();
            return { content: all.length ? all.map((j) => describeJob(agent.jobs.get(j.id))).join('\n') : 'No background jobs.' };
          }
          const job = agent.jobs.get(args.task_id);
          if (!job) throw new Error(`No background job ${args.task_id}. Jobs: ${agent.jobs.list().map((j) => j.id).join(', ') || 'none'}`);
          const wait = Math.min(Math.max(0, args.wait_seconds || 0), 300) * 1000;
          if (wait && job.status === 'running') {
            await Promise.race([job.done, new Promise((r) => setTimeout(r, wait)), new Promise((r) => ctx.signal?.addEventListener('abort', r, { once: true }))]);
          }
          if (job.status !== 'running') job.notified = true; // the model has the result now
          return { content: describeJob(job, { full: true }) };
        },
      },
      {
        name: 'task_cancel',
        kind: 'meta',
        description: 'Stop a background job (sub-agent or shell) by task_id.',
        parameters: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
        summarize: (a) => a.task_id,
        async run(args) {
          const job = agent.jobs.get(args.task_id);
          if (!job) throw new Error(`No background job ${args.task_id}`);
          if (!agent.jobs.cancel(args.task_id)) return { content: `${args.task_id} already ${job.status}.` };
          return { content: `Cancelled ${args.task_id}.` };
        },
      },
    ];
  }

  // ---------------------------------------------------------------- compaction & titles

  async compact({ signal, midRun = false, instructions = '' } = {}) {
    const msgs = this.session.messages.filter((m) => !m._ui);
    if (!msgs.length) return false;
    this.status('Compacting conversation…');
    this.emit('compacting', { active: true });
    try {
      let summary = null, failure = null;
      try { summary = await this.summarize(msgs, { signal, instructions }); }
      catch (e) { if (signal?.aborted) throw e; failure = e.message || String(e); }
      const ui = this.session.messages.filter((m) => m._ui);
      const cont = midRun ? '\n\nContinue the task from where you left off without asking the user further questions.' : '';
      let replacement;
      if (summary) {
        replacement = [{ role: 'user', content: `This session is being continued from a previous conversation that ran out of context. Summary of the earlier conversation:\n\n${summary}${cont}`, _summary: true, _id: uid(), _ts: Date.now() }];
      } else {
        // Summarization itself failed: fall back to keeping the original request plus the most recent turns that fit.
        const first = msgs.find((m) => m.role === 'user' && !m._hidden && !m._summary) || msgs.find((m) => m._summary);
        const tail = this.recentTail(msgs, this.contextWindow() * 0.3);
        const firstText = first ? textOfContent(first.content).slice(0, 8000) : '';
        replacement = [
          { role: 'user', content: `Earlier parts of this conversation were dropped to fit the context window (summarization failed: ${failure}).${firstText ? `\n\nThe original request was:\n${firstText}` : ''}\n\nThe most recent messages follow.${tail.length ? '' : cont}`, _summary: true, _id: uid(), _ts: Date.now() },
          ...tail,
        ];
        if (!tail.length || tail[tail.length - 1].role !== 'user') replacement.push({ role: 'user', content: `[System note] Context was truncated.${cont || ' Continue.'}`, _hidden: true, _id: uid() });
      }
      this.session.archived = [...(this.session.archived || []), ...msgs];
      this.session.messages.splice(0, this.session.messages.length, ...ui.slice(-3), ...replacement);
      this.session.contextTokens = estimateTokens(replacement);
      this.fileState.clear();
      this.persist();
      this.emit('compacted', { messages: this.session.messages, contextTokens: this.session.contextTokens, contextWindow: this.contextWindow() });
      if (failure) this.addNotice(`Couldn't summarize the conversation (${failure.slice(0, 160)}); kept the original request and recent messages instead.`, 'info');
      return true;
    } finally {
      this.emit('compacting', { active: false });
    }
  }

  /** Most recent messages within a token budget, starting at a real user message so tool pairs stay intact. */
  recentTail(msgs, budget) {
    let used = 0, start = msgs.length;
    for (let i = msgs.length - 1; i >= 0; i--) {
      used += estimateTokens([msgs[i]]);
      if (used > budget) break;
      start = i;
    }
    while (start < msgs.length && !(msgs[start].role === 'user' && !msgs[start]._hidden)) start++;
    return msgs.slice(start);
  }

  /**
   * Summarize a conversation without replaying it as structured messages: it's rendered to a
   * plain-text transcript (immune to malformed tool-call history) and summarized in chunks
   * that each fit the model's window, carrying a running summary forward.
   */
  async summarize(msgs, { signal, instructions = '' } = {}) {
    const cfg = this.getConfig();
    const entries = transcriptEntries(msgs);
    const budget = Math.max(8000, Math.min(Math.floor(this.contextWindow() * 0.45 * 3.5), 600000));
    const chunks = [];
    let cur = '';
    for (let e of entries) {
      if (e.length > budget) e = e.slice(0, budget - 200) + '\n…[truncated]';
      if (cur && cur.length + e.length + 2 > budget) { chunks.push(cur); cur = ''; }
      cur += (cur ? '\n\n' : '') + e;
    }
    if (cur) chunks.push(cur);
    let summary = '';
    for (let i = 0; i < chunks.length; i++) {
      if (chunks.length > 1) this.status(`Compacting conversation (part ${i + 1} of ${chunks.length})…`);
      const prompt = (summary ? `Summary of the earlier part of the conversation:\n\n${summary}\n\n` : '')
        + `Conversation transcript${chunks.length > 1 ? ` (part ${i + 1} of ${chunks.length})` : ''}:\n<transcript>\n${chunks[i]}\n</transcript>\n\n${COMPACT_PROMPT}`
        + (summary ? '\n\nMerge the earlier summary and this transcript into one complete, updated summary.' : '')
        + (instructions ? `\n\nAdditional focus: ${instructions}` : '');
      summary = (await complete({
        provider: this.provider(),
        model: this.model(),
        messages: [
          { role: 'system', content: 'You write precise, detailed summaries of coding-agent conversations so another engineer can continue the work seamlessly.' },
          { role: 'user', content: prompt },
        ],
        maxTokens: Math.min(cfg.maxTokens || 8000, 8000),
        signal,
      })).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      if (!summary) throw new Error('model returned an empty summary');
    }
    return summary;
  }

  async maybeTitle() {
    const s = this.session;
    const cfg = this.getConfig();
    if (s._titled || cfg.generateTitles === false) return;
    const first = s.messages.find((m) => m.role === 'user' && !m._ui && !m._hidden);
    if (!first || !s.messages.some((m) => m.role === 'assistant')) return;
    s._titled = true;
    const text = typeof first.content === 'string' ? first.content : first.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
    try {
      const t = await complete({
        provider: this.provider(),
        model: cfg.titleModel || this.model(),
        messages: [{ role: 'user', content: `Write a 3-6 word title for a coding session that starts with this request. Reply with the title only, no quotes or punctuation at the end.\n\n${text.slice(0, 2000)}` }],
        maxTokens: 400,
      });
      const title = t.replace(/<think>[\s\S]*?<\/think>/g, '').trim().split('\n').filter(Boolean).pop()?.replace(/^["'#*\s]+|["'.*\s]+$/g, '').slice(0, 80);
      // Ignore replies that aren't a plain title (e.g. JSON or code from a confused model).
      if (title && !s._userTitle && !/^[\[{<`]/.test(title) && !/[{}]/.test(title)) { s.title = title; this.persist(); this.emit('title', { title }); }
    } catch {}
  }
}

module.exports = { Agent, toApi, parseArgs, estimateTokens, transcriptEntries, validJsonArgs, BUILTIN_TOOLS };
