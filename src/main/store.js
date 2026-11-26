'use strict';
// Persistence for config (API keys encrypted with OS keychain via safeStorage)
// and sessions (one JSON file per session, written atomically & debounced).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_CONFIG = {
  providers: [
    { id: 'openai', name: 'OpenAI', baseURL: 'https://api.openai.com/v1', apiKey: '', defaultModel: 'gpt-4.1', maxTokensParam: 'max_completion_tokens' },
    { id: 'ollama', name: 'Ollama (local)', baseURL: 'http://localhost:11434/v1', apiKey: '', defaultModel: '' },
  ],
  activeProviderId: 'openai',
  temperature: '',
  maxTokens: 16000,
  reasoningEffort: 'default',
  contextWindow: 128000,
  autoCompact: true,
  compactThreshold: 0.85,
  customInstructions: '',
  defaultMode: 'default',
  enableSubagents: true,
  generateTitles: true,
  mcpServers: {},
  theme: 'system',
  themeLight: 'operator-light',
  themeDark: 'operator-dark',
  fontSize: 14,
  recentWorkspaces: [],
  projects: null, // see projects.js
  lastWorkspace: '',
};

class ConfigStore {
  constructor(dir, safeStorage) {
    this.file = path.join(dir, 'config.json');
    this.safe = safeStorage && safeStorage.isEncryptionAvailable() ? safeStorage : null;
    this.data = structuredClone(DEFAULT_CONFIG);
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...this.data, ...raw };
      for (const p of this.data.providers) {
        delete p.contextWindow; // legacy manual setting; now auto-detected
        if (p.apiKeyEnc) { p.apiKey = this.decrypt(p.apiKeyEnc); delete p.apiKeyEnc; }
      }
    } catch {}
  }
  encrypt(s) {
    if (!s) return '';
    return this.safe ? 'enc:' + this.safe.encryptString(s).toString('base64') : 'b64:' + Buffer.from(s).toString('base64');
  }
  decrypt(s) {
    try {
      if (s.startsWith('enc:') && this.safe) return this.safe.decryptString(Buffer.from(s.slice(4), 'base64'));
      if (s.startsWith('b64:')) return Buffer.from(s.slice(4), 'base64').toString();
    } catch {}
    return '';
  }
  get() { return this.data; }
  /** Renderer-safe view: API keys masked. */
  public() {
    return { ...this.data, providers: this.data.providers.map((p) => ({ ...p, apiKey: undefined, hasKey: !!p.apiKey })) };
  }
  update(patch) {
    if (patch.providers) {
      patch.providers = patch.providers.map((p) => {
        const old = this.data.providers.find((x) => x.id === p.id);
        const next = { ...p };
        if (next.apiKey === undefined || next.apiKey === null) next.apiKey = old?.apiKey || '';
        delete next.hasKey;
        if (!next.id) next.id = crypto.randomBytes(4).toString('hex');
        return next;
      });
    }
    this.data = { ...this.data, ...patch };
    this.save();
    return this.public();
  }
  save() {
    const out = { ...this.data, providers: this.data.providers.map(({ apiKey, ...p }) => ({ ...p, apiKeyEnc: this.encrypt(apiKey) })) };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

class SessionStore {
  constructor(dir) {
    this.dir = path.join(dir, 'sessions');
    fs.mkdirSync(this.dir, { recursive: true });
    this.timers = new Map();
    this.cache = new Map();
  }
  file(id) { return path.join(this.dir, `${id.replace(/[^a-zA-Z0-9_-]/g, '')}.json`); }
  create({ cwd, providerId, model, mode }) {
    const s = {
      id: `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      title: 'New session',
      cwd,
      providerId,
      model,
      mode: mode || 'default',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      todos: [],
      usage: { input: 0, output: 0, cached: 0, requests: 0 },
      contextTokens: 0,
      rules: [],
      changes: {},
    };
    this.cache.set(s.id, s);
    return s;
  }
  async list() {
    const files = (await fsp.readdir(this.dir)).filter((f) => f.endsWith('.json'));
    const out = [];
    await Promise.all(files.map(async (f) => {
      try {
        const id = f.slice(0, -5);
        const s = this.cache.get(id) || JSON.parse(await fsp.readFile(path.join(this.dir, f), 'utf8'));
        if (!s.messages?.length && !this.cache.has(id)) return;
        out.push({ id: s.id, title: s.title, cwd: s.cwd, projectId: s.projectId, updatedAt: s.updatedAt, createdAt: s.createdAt, pinned: !!s.pinned, messageCount: s.messages.length, scheduledTaskId: s.scheduledTaskId });
      } catch {}
    }));
    for (const s of this.cache.values()) if (!out.find((x) => x.id === s.id) && s.messages.length) out.push({ id: s.id, title: s.title, cwd: s.cwd, projectId: s.projectId, updatedAt: s.updatedAt, createdAt: s.createdAt, pinned: !!s.pinned, scheduledTaskId: s.scheduledTaskId });
    return out.sort((a, b) => (b.pinned - a.pinned) || b.updatedAt - a.updatedAt);
  }
  async load(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const s = JSON.parse(await fsp.readFile(this.file(id), 'utf8'));
    this.cache.set(id, s);
    return s;
  }
  save(s, immediate = false) {
    this.cache.set(s.id, s);
    clearTimeout(this.timers.get(s.id));
    const write = () => {
      this.timers.delete(s.id);
      if (!s.messages.length) return;
      const tmp = this.file(s.id) + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify(s));
        fs.renameSync(tmp, this.file(s.id));
      } catch (e) { console.error('session save failed', e); }
    };
    if (immediate) write(); else this.timers.set(s.id, setTimeout(write, 400));
  }
  flushAll() { for (const [id] of this.timers) { const s = this.cache.get(id); if (s) this.save(s, true); } }
  async remove(id) {
    clearTimeout(this.timers.get(id));
    this.cache.delete(id);
    await fsp.rm(this.file(id), { force: true });
  }
}

module.exports = { ConfigStore, SessionStore, DEFAULT_CONFIG };
