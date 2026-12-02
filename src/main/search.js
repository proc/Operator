'use strict';
// Search across chats, coding sessions, projects and scheduled tasks, for the search window.
// Session text is read from the session files once and kept until the session changes.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MAX_TEXT = 400000; // characters of one session's messages that are searched
const SNIPPET = 110; // characters of context shown around a match

/** The words a message shows in the transcript (hidden reminders and tool output are left out). */
function messageText(m) {
  if (!m || m._hidden || (m.role !== 'user' && m.role !== 'assistant')) return '';
  if (m.role === 'user' && m._display != null) return String(m._display);
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n');
  return '';
}

/** What is searched in a session: its title and its messages' text. */
function sessionDoc(s) {
  const parts = [];
  let n = 0;
  for (const m of s.messages || []) {
    const text = messageText(m).trim();
    if (!text) continue;
    parts.push({ role: m.role, text });
    n += text.length;
    if (n > MAX_TEXT) break;
  }
  return { id: s.id, title: s.title || '', kind: s.kind, cwd: s.cwd, projectId: s.projectId, updatedAt: s.updatedAt || 0, pinned: !!s.pinned, scheduledTaskId: s.scheduledTaskId, parts };
}

/** Lower-cased search words; quoted text stays one phrase. */
function terms(q) {
  const out = [];
  String(q || '').toLowerCase().replace(/"([^"]+)"|(\S+)/g, (_, a, b) => { out.push((a || b).trim()); return ''; });
  return out.filter(Boolean);
}

/** Where each word occurs in `text` ([start, end] pairs, sorted, merged); null unless every word occurs. */
function matchRanges(text, words) {
  if (!words.length) return null;
  const low = String(text || '').toLowerCase();
  const ranges = [];
  for (const w of words) {
    let i = low.indexOf(w);
    if (i < 0) return null;
    while (i >= 0 && ranges.length < 200) { ranges.push([i, i + w.length]); i = low.indexOf(w, i + w.length); }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([...r]);
  }
  return merged;
}

/** A line of text around the first match of `words`, with where they occur in it. */
function snippet(text, words, width = SNIPPET) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  const all = matchRanges(flat, words) || [];
  const at = all.length ? all[0][0] : 0;
  const len = all.length ? all[0][1] - all[0][0] : 0;
  let start = Math.max(0, at - Math.floor(Math.max(0, width - len) / 3));
  if (start > 0) { const sp = flat.indexOf(' ', start); if (sp > 0 && sp < at) start = sp + 1; }
  let end = Math.min(flat.length, Math.max(start + width, at + len));
  if (end < flat.length) { const sp = flat.lastIndexOf(' ', end); if (sp >= at + len) end = sp; }
  const pre = start > 0 ? '…' : '';
  const ranges = all.filter(([a, b]) => a >= start && b <= end).map(([a, b]) => [a - start + pre.length, b - start + pre.length]);
  return { text: pre + flat.slice(start, end) + (end < flat.length ? '…' : ''), ranges };
}

/**
 * Search one session. Returns null when not every word is in its title or in one of its messages.
 * Title hits rank above message hits; more matching messages and recent activity rank higher.
 */
function searchDoc(doc, words) {
  const titleRanges = matchRanges(doc.title, words);
  let first = null, hits = 0;
  for (const p of doc.parts) {
    const r = matchRanges(p.text, words);
    if (!r) continue;
    hits++;
    if (!first) first = { part: p };
  }
  if (!titleRanges && !hits) return null;
  const snip = first ? { role: first.part.role, ...snippet(first.part.text, words) } : null;
  return { titleRanges: titleRanges || [], snippet: snip, hits, score: (titleRanges ? 1000 : 0) + Math.min(hits, 50) * 10 };
}

/**
 * @param {object} data
 * @param {Array} data.docs      sessionDoc()s (projectId already resolved for coding sessions)
 * @param {Array} data.projects  [{ id, name, cwd }]
 * @param {Array} data.tasks     scheduled tasks [{ id, name, prompt, describe, enabled, projectId }]
 * @param {string} query
 * @param {object} [o]
 * @param {'all'|'chats'|'sessions'|'projects'|'scheduled'} [o.type]
 * @param {string} [o.projectId]  only coding sessions and tasks in this project (chats have none)
 * @param {number} [o.since]      only sessions updated at or after this time (ms)
 * @param {number} [o.limit]      results per kind
 */
function search({ docs = [], projects = [], tasks = [] }, query, o = {}) {
  const words = terms(query);
  const type = o.type || 'all';
  const limit = o.limit || 50;
  const want = (t) => type === 'all' || type === t;
  const out = { query: String(query || ''), chats: [], sessions: [], projects: [], scheduled: [] };
  if (!words.length) return out;
  const now = Date.now();
  for (const d of docs) {
    const chat = d.kind === 'chat';
    if (!want(chat ? 'chats' : 'sessions')) continue;
    if (o.projectId && (chat || d.projectId !== o.projectId)) continue;
    if (o.since && (d.updatedAt || 0) < o.since) continue;
    const r = searchDoc(d, words);
    if (!r) continue;
    // A little weight for recent work: up to 9 points over the last month.
    const fresh = Math.max(0, 9 - Math.floor((now - (d.updatedAt || 0)) / (3.5 * 86400e3)));
    (chat ? out.chats : out.sessions).push({
      type: chat ? 'chat' : 'session', id: d.id, title: d.title, kind: d.kind, projectId: chat ? undefined : d.projectId,
      updatedAt: d.updatedAt, pinned: d.pinned, titleRanges: r.titleRanges, snippet: r.snippet, hits: r.hits, score: r.score + fresh,
    });
  }
  const byScore = (a, b) => (b.score - a.score) || ((b.updatedAt || 0) - (a.updatedAt || 0));
  out.chats.sort(byScore); out.sessions.sort(byScore);
  out.chats = out.chats.slice(0, limit); out.sessions = out.sessions.slice(0, limit);
  if (want('projects') && !o.since) {
    for (const p of projects) {
      if (o.projectId && p.id !== o.projectId) continue;
      const nameRanges = matchRanges(p.name, words);
      const pathRanges = matchRanges(p.cwd, words);
      if (!nameRanges && !pathRanges) continue;
      out.projects.push({ type: 'project', id: p.id, title: p.name, cwd: p.cwd, titleRanges: nameRanges || [], pathRanges: pathRanges || [], score: nameRanges ? 2 : 1 });
    }
    out.projects.sort((a, b) => b.score - a.score).splice(limit);
  }
  if (want('scheduled') && !o.since) {
    for (const t of tasks) {
      if (o.projectId && t.projectId !== o.projectId) continue;
      const nameRanges = matchRanges(t.name, words);
      const promptRanges = matchRanges(t.prompt, words);
      if (!nameRanges && !promptRanges) continue;
      out.scheduled.push({
        type: 'task', id: t.id, title: t.name, describe: t.describe || '', enabled: t.enabled !== false, projectId: t.projectId,
        titleRanges: nameRanges || [], snippet: promptRanges ? snippet(t.prompt, words) : null, score: nameRanges ? 2 : 1,
      });
    }
    out.scheduled.sort((a, b) => b.score - a.score).splice(limit);
  }
  return out;
}

/** Keeps each session's searchable text, reading a session file again only when it changed. */
class SearchIndex {
  /** @param {import('./store').SessionStore} store */
  constructor(store) {
    this.store = store;
    this.docs = new Map(); // id -> { mtime, updatedAt, doc }
  }
  async all() {
    const dir = this.store.dir;
    let files = [];
    try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')); } catch {}
    const seen = new Set();
    await Promise.all(files.map(async (f) => {
      const id = f.slice(0, -5);
      seen.add(id);
      const live = this.store.cache.get(id);
      const had = this.docs.get(id);
      if (live) {
        if (!had || had.live !== live || had.updatedAt !== live.updatedAt || had.count !== live.messages?.length) this.docs.set(id, { live, updatedAt: live.updatedAt, count: live.messages?.length, doc: sessionDoc(live) });
        return;
      }
      try {
        const st = await fsp.stat(path.join(dir, f));
        if (had && !had.live && had.mtime === st.mtimeMs) return;
        const s = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
        this.docs.set(id, { mtime: st.mtimeMs, doc: sessionDoc(s) });
      } catch { this.docs.delete(id); }
    }));
    // Sessions not saved yet (first message still being written).
    for (const s of this.store.cache.values()) {
      if (seen.has(s.id) || !s.messages?.length) continue;
      seen.add(s.id);
      this.docs.set(s.id, { live: s, updatedAt: s.updatedAt, count: s.messages.length, doc: sessionDoc(s) });
    }
    for (const id of [...this.docs.keys()]) if (!seen.has(id)) this.docs.delete(id);
    return [...this.docs.values()].map((x) => x.doc).filter((d) => d.parts.length || d.title);
  }
}

module.exports = { search, SearchIndex, sessionDoc, messageText, matchRanges, snippet, terms };
