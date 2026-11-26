'use strict';
// Connectors: outside services (Gmail, …) a session can add to its prompt.
// Credentials live in connectors.json, with secrets encrypted via the OS keychain.
const fs = require('fs');
const path = require('path');
const { GmailAccount, gmailTools, gmailPrompt } = require('./gmail');
const { builtinGoogleClient } = require('./google-client');
const { GitHubAccount, githubTools, githubPrompt, cachedRepo } = require('./github');
const { CalendarAccount, calendarTools, calendarPrompt } = require('./calendar');
const { builtinGitHubClient } = require('./github-client');

const SECRET_KEYS = new Set(['clientSecret', 'refreshToken', 'token']);

class ConnectorStore {
  constructor(dir, { encrypt, decrypt }) {
    this.file = path.join(dir, 'connectors.json');
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    this.data = {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [name, v] of Object.entries(raw)) {
        this.data[name] = {};
        for (const [k, val] of Object.entries(v || {})) {
          if (k.endsWith('Enc')) this.data[name][k.slice(0, -3)] = decrypt(val);
          else this.data[name][k] = val;
        }
      }
    } catch {}
  }
  scope(name) {
    return {
      get: () => ({ ...(this.data[name] || {}) }),
      set: (patch) => { this.data[name] = { ...(this.data[name] || {}), ...patch }; this.save(); },
    };
  }
  save() {
    const out = {};
    for (const [name, v] of Object.entries(this.data)) {
      out[name] = {};
      for (const [k, val] of Object.entries(v)) {
        if (SECRET_KEYS.has(k)) { if (val) out[name][`${k}Enc`] = this.encrypt(val); } else out[name][k] = val;
      }
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

const CATALOG = [
  { id: 'gmail', name: 'Gmail', description: 'Search, read, draft, organize and send email' },
  { id: 'gcal', name: 'Google Calendar', description: 'Read your schedule, find free time, create and change events' },
  { id: 'github', name: 'GitHub', description: 'Issues, pull requests, reviews and CI checks' },
];

class Connectors {
  constructor({ dir, encrypt, decrypt, openExternal, googleClient = builtinGoogleClient, githubClient = builtinGitHubClient }) {
    this.store = new ConnectorStore(dir, { encrypt, decrypt });
    this.gmail = new GmailAccount(this.store.scope('gmail'), openExternal, googleClient);
    this.github = new GitHubAccount(this.store.scope('github'), githubClient);
    this.calendar = new CalendarAccount(this.store.scope('gcal'), openExternal, googleClient);
  }
  list() {
    return CATALOG.map((c) => ({ ...c, ...(c.id === 'gmail' ? this.gmail.status() : c.id === 'github' ? this.github.status() : c.id === 'gcal' ? this.calendar.status() : {}) }));
  }
  /** Connectors that are both added to the session and connected. */
  active(session) {
    const want = new Set(session?.connectors || []);
    const connected = { gmail: () => this.gmail.status().connected, github: () => this.github.status().connected, gcal: () => this.calendar.status().connected };
    return CATALOG.filter((c) => want.has(c.id) && (connected[c.id]?.() ?? true)).map((c) => c.id);
  }
  tools(session, { subagent = false } = {}) {
    const ids = this.active(session);
    const out = [];
    if (ids.includes('gmail')) out.push(...gmailTools(this.gmail, { readOnly: subagent }));
    if (ids.includes('gcal')) out.push(...calendarTools(this.calendar, { readOnly: subagent }));
    if (ids.includes('github')) out.push(...githubTools(this.github, { cwd: session?.cwd, readOnly: subagent }));
    return out;
  }
  prompts(session) {
    const ids = this.active(session);
    const out = [];
    if (ids.includes('gmail')) out.push(gmailPrompt(this.gmail.status().email));
    if (ids.includes('gcal')) out.push(calendarPrompt(this.calendar.status().email));
    if (ids.includes('github')) out.push(githubPrompt(this.github.status().login, cachedRepo(session?.cwd)));
    return out;
  }
}

module.exports = { Connectors, ConnectorStore, CATALOG };
