'use strict';
// Minimal Model Context Protocol client: stdio (newline-delimited JSON-RPC)
// and Streamable HTTP transports. Exposes tools as `mcp__<server>__<tool>`.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { truncateMiddle } = require('./tools/shell');

const PROTOCOL_VERSION = '2025-06-18';

class StdioTransport extends EventEmitter {
  constructor({ command, args = [], env = {}, cwd }) {
    super();
    this.proc = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    this.buf = '';
    this.stderr = '';
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        try { this.emit('message', JSON.parse(line)); } catch {}
      }
    });
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.proc.on('error', (e) => this.emit('close', e));
    this.proc.on('close', (code) => this.emit('close', new Error(`exited with ${code}. ${this.stderr.trim().split('\n').slice(-3).join(' ')}`)));
  }
  send(msg) { this.proc.stdin.write(JSON.stringify(msg) + '\n'); }
  close() { try { this.proc.kill(); } catch {} }
}

class HttpTransport extends EventEmitter {
  constructor({ url, headers = {} }) {
    super();
    this.url = url;
    this.headers = headers;
    this.sessionId = null;
  }
  async send(msg) {
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}), ...this.headers },
        body: JSON.stringify(msg),
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (msg.id == null) return;
      if (!res.ok) { this.emit('message', { jsonrpc: '2.0', id: msg.id, error: { message: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` } }); return; }
      const type = res.headers.get('content-type') || '';
      if (type.includes('event-stream')) {
        const { SSEParser } = require('./llm');
        const p = new SSEParser((data) => { try { this.emit('message', JSON.parse(data)); } catch {} });
        const dec = new TextDecoder();
        for await (const chunk of res.body) p.feed(dec.decode(chunk, { stream: true }));
        p.end();
      } else {
        const j = await res.json();
        for (const m of Array.isArray(j) ? j : [j]) this.emit('message', m);
      }
    } catch (e) {
      if (msg.id != null) this.emit('message', { jsonrpc: '2.0', id: msg.id, error: { message: e.message } });
    }
  }
  close() {}
}

const MAX_INSTRUCTIONS = 8000; // per server, so one server can't flood the prompt

class MCPClient {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    this.instructions = '';
    this.status = 'stopped';
    this.error = null;
  }
  async start(cwd) {
    this.status = 'starting';
    this.transport = this.config.url ? new HttpTransport(this.config) : new StdioTransport({ ...this.config, cwd });
    this.transport.on('message', (m) => this._onMessage(m));
    this.transport.on('close', (e) => {
      this.status = 'error';
      this.error = e?.message || 'closed';
      for (const { reject } of this.pending.values()) reject(new Error(`MCP server ${this.name} ${this.error}`));
      this.pending.clear();
    });
    const init = await this.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'operator', version: '0.1.0' } }, 30000);
    // Optional guidance from the server on how to use its tools (MCP `instructions`).
    this.instructions = typeof init?.instructions === 'string' ? init.instructions.trim().slice(0, MAX_INSTRUCTIONS) : '';
    this.notify('notifications/initialized');
    const tools = [];
    let cursor;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {}, 30000);
      tools.push(...(r.tools || []));
      cursor = r.nextCursor;
    } while (cursor);
    this.tools = tools;
    this.status = 'ready';
    return tools;
  }
  _onMessage(m) {
    if (m.id != null && this.pending.has(m.id)) {
      const { resolve, reject, timer } = this.pending.get(m.id);
      clearTimeout(timer);
      this.pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message || JSON.stringify(m.error)));
      else resolve(m.result);
    } else if (m.method && m.id != null) {
      // Server -> client request (e.g. ping, roots/list): respond minimally.
      const result = m.method === 'roots/list' ? { roots: [] } : {};
      this.transport.send({ jsonrpc: '2.0', id: m.id, result });
    }
  }
  request(method, params, timeout = 120000, signal) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP ${this.name}.${method} timed out`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      signal?.addEventListener('abort', () => {
        if (!this.pending.has(id)) return;
        clearTimeout(timer); this.pending.delete(id);
        this.notify('notifications/cancelled', { requestId: id });
        reject(new Error('aborted'));
      }, { once: true });
      this.transport.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) { this.transport.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); }
  stop() { this.transport?.close(); this.status = 'stopped'; }
}

function sanitize(s) { return String(s).replace(/[^A-Za-z0-9_-]/g, '_'); }

class MCPManager {
  constructor() { this.clients = new Map(); }

  /** servers: { name: {command,args,env} | {url,headers}, disabled? } */
  async sync(servers = {}, cwd) {
    const wanted = Object.entries(servers).filter(([, c]) => c && !c.disabled);
    const key = (c) => JSON.stringify(c);
    for (const [name, client] of this.clients) {
      const cfg = servers[name];
      if (!cfg || cfg.disabled || key(cfg) !== key(client.config)) { client.stop(); this.clients.delete(name); }
    }
    await Promise.all(wanted.map(async ([name, cfg]) => {
      if (this.clients.has(name) && this.clients.get(name).status === 'ready') return;
      const c = new MCPClient(name, cfg);
      this.clients.set(name, c);
      try { await c.start(cwd); } catch (e) { c.status = 'error'; c.error = e.message; c.stop(); c.status = 'error'; }
    }));
    return this.status();
  }
  status() {
    return [...this.clients.values()].map((c) => ({ name: c.name, status: c.status, error: c.error, tools: c.tools.map((t) => t.name), instructions: !!c.instructions }));
  }
  /** Instructions from connected servers: [{ server, text }]. */
  instructions() {
    return [...this.clients.values()].filter((c) => c.status === 'ready' && c.instructions).map((c) => ({ server: c.name, text: c.instructions }));
  }
  /** Tool objects compatible with the agent tool registry. */
  tools() {
    const out = [];
    for (const c of this.clients.values()) {
      if (c.status !== 'ready') continue;
      for (const t of c.tools) {
        const readOnly = t.annotations?.readOnlyHint === true;
        out.push({
          name: `mcp__${sanitize(c.name)}__${sanitize(t.name)}`.slice(0, 64),
          kind: readOnly ? 'read' : 'mcp',
          description: `[MCP ${c.name}] ${t.description || t.name}`.slice(0, 2000),
          parameters: t.inputSchema || { type: 'object', properties: {} },
          summarize: (a) => JSON.stringify(a).slice(0, 120),
          async run(args, ctx) {
            const r = await c.request('tools/call', { name: t.name, arguments: args || {} }, 600000, ctx.signal);
            const parts = [];
            let image;
            for (const p of r.content || []) {
              if (p.type === 'text') parts.push(p.text);
              else if (p.type === 'image') { image = `data:${p.mimeType};base64,${p.data}`; parts.push(`[image ${p.mimeType}]`); }
              else if (p.type === 'resource') parts.push(p.resource?.text || `[resource ${p.resource?.uri}]`);
              else parts.push(JSON.stringify(p));
            }
            if (r.structuredContent && !parts.length) parts.push(JSON.stringify(r.structuredContent, null, 2));
            return { content: truncateMiddle(parts.join('\n') || '(empty result)', 50000), isError: !!r.isError, image };
          },
        });
      }
    }
    return out;
  }
  stopAll() { for (const c of this.clients.values()) c.stop(); this.clients.clear(); }
}

module.exports = { MCPManager, MCPClient };
