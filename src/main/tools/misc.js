'use strict';
const { truncateMiddle } = require('./shell');
const documents = require('../documents');

function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre|blockquote)>/gi, '\n')
    .replace(/<h([1-6])[^>]*>/gi, (_, n) => '\n' + '#'.repeat(+n) + ' ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, t) => `[${t.replace(/<[^>]+>/g, '').trim()}](${h})`)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const webFetch = {
  name: 'web_fetch',
  kind: 'network',
  description: 'Fetch a URL (http/https) and return its content as readable text (HTML is converted to markdown-ish text; PDF and Office documents to their text). Max ~50k chars.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The URL to fetch' },
      max_chars: { type: 'integer', description: 'Max characters to return (default 50000)' },
    },
    required: ['url'],
  },
  summarize: (a) => a.url,
  async run(args, ctx) {
    const url = new URL(args.url);
    if (!/^https?:$/.test(url.protocol)) throw new Error('Only http(s) URLs are supported');
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(new Error('timeout')), 30000);
    ctx.signal?.addEventListener('abort', () => ac.abort(), { once: true });
    try {
      const res = await fetch(url, { signal: ac.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Operator/0.1)', Accept: 'text/html,application/json,text/plain,*/*' } });
      const type = res.headers.get('content-type') || '';
      let text;
      const doc = res.ok && documents.kindOf(res.url, type);
      if (doc) {
        try { text = documents.extractText(Buffer.from(await res.arrayBuffer()), doc).text; } catch (e) { return { content: `URL: ${res.url}\nStatus: ${res.status}\nContent-Type: ${type}\n\nCould not read this document: ${e.message}.`, isError: true }; }
      } else {
        text = await res.text();
        if (type.includes('html')) text = htmlToText(text);
      }
      const max = Math.min(args.max_chars || 50000, 200000);
      return { content: `URL: ${res.url}\nStatus: ${res.status}\nContent-Type: ${type}\n\n${truncateMiddle(text, max)}`, isError: !res.ok };
    } finally { clearTimeout(t); }
  },
};

// ---------------------------------------------------------------- task list
// Models phrase task updates many ways ("done", "in-progress", {step, status}, "[x] item",
// only the changed items…). Normalize all of it so the list the user sees stays accurate.

function normStatus(v, t = {}) {
  if (t.completed === true || t.done === true || t.checked === true) return 'completed';
  const x = String(v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (/^(completed?|done|finished|finish|resolved|closed|success(ful)?|succeeded|passed|x|\[x\]|✓|✔|✅|true|checked|complete_)$/.test(x)) return 'completed';
  if (/^(in_?progress|inprogress|active|doing|started|running|current|working|wip|ongoing|underway|now|next_up)$/.test(x)) return 'in_progress';
  if (/^(cancell?ed|skipped?|abandoned|dropped|won'?t_?do|wontfix|obsolete|not_needed|n\/a|na|removed|deferred)$/.test(x)) return 'cancelled';
  return 'pending';
}

const ITEM_TEXT = ['content', 'step', 'task', 'title', 'text', 'description', 'name', 'item', 'todo', 'label', 'summary'];
const LIST_KEYS = ['todos', 'plan', 'tasks', 'items', 'steps', 'list', 'todo_list', 'checklist'];

function normItem(t) {
  if (typeof t === 'string') {
    // "[x] Write tests", "- [ ] Deploy", "✅ Done thing"
    const m = t.match(/^\s*(?:[-*]\s*)?\[(.)\]\s*(.*)$/) || t.match(/^\s*(✅|✔|☑|🔄|⏳|☐|⬜)\s*(.*)$/u);
    if (m) {
      const mark = m[1].toLowerCase();
      const status = /x|✅|✔|☑/u.test(mark) ? 'completed' : /~|>|\*|🔄|⏳/u.test(mark) ? 'in_progress' : mark === '-' ? 'cancelled' : 'pending';
      return { content: m[2].trim(), status };
    }
    return { content: t.trim(), status: 'pending' };
  }
  if (!t || typeof t !== 'object') return null;
  const key = ITEM_TEXT.find((k) => typeof t[k] === 'string' && t[k].trim());
  return { content: key ? t[key].trim() : '', status: normStatus(t.status ?? t.state ?? t.progress, t), id: t.id ?? t.index ?? t.number };
}

const sameText = (a, b) => a.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Turns whatever the model sent into the new list, merging partial updates into `current`. */
function normalizeTodos(args, current = []) {
  let raw = LIST_KEYS.map((k) => args?.[k]).find((v) => v != null);
  if (typeof raw === 'string') raw = raw.split('\n').filter((l) => l.trim());
  if (raw && !Array.isArray(raw) && typeof raw === 'object') raw = [raw];
  const items = (Array.isArray(raw) ? raw : []).map(normItem).filter(Boolean);
  // Partial update: only some items, each naming an existing one (by id/number or text).
  const find = (it) => {
    if (it.id != null) {
      const n = Number(it.id);
      if (Number.isInteger(n) && n >= 1 && n <= current.length && (!it.content || sameText(it.content, current[n - 1].content))) return n - 1;
    }
    return it.content ? current.findIndex((c) => sameText(c.content, it.content)) : -1;
  };
  const isPartial = current.length && (args?.merge === true || (items.length < current.length && items.length > 0 && items.every((it) => find(it) >= 0)));
  if (isPartial) {
    const next = current.map((t) => ({ ...t }));
    for (const it of items) { const i = find(it); if (i >= 0) next[i].status = it.status; }
    return { todos: next, merged: true };
  }
  return { todos: items.filter((t) => t.content).map(({ content, status }) => ({ content, status })), merged: false };
}

const todoWrite = {
  name: 'todo_write',
  kind: 'meta',
  description:
    'Create/update the task list for the current work. Use it for multi-step tasks (3+ steps) to plan and track progress. Send the full list every time, with each item\'s status: "pending", "in_progress" or "completed" ("cancelled" for items you decided not to do). Keep exactly one item in_progress while working, and mark an item completed as soon as it is done — before starting the next one.',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  summarize: (a) => `${(a.todos || []).filter((t) => normStatus(t.status, t) === 'completed').length}/${(a.todos || []).length} done`,
  async run(args, ctx) {
    const { todos, merged } = normalizeTodos(args, ctx.getTodos?.() || []);
    if (!todos.length) throw new Error('No tasks found. Pass todos: [{ content, status }] with the full list.');
    ctx.setTodos(todos);
    const done = todos.filter((t) => t.status === 'completed').length;
    const open = todos.filter((t) => t.status === 'pending' || t.status === 'in_progress').length;
    const mark = { completed: 'x', in_progress: '~', cancelled: '-', pending: ' ' };
    return {
      content: `Todo list ${merged ? 'updated (merged your changes into the existing list)' : 'updated'}: ${done}/${todos.length} completed${open ? `, ${open} open` : ''}.\n${todos.map((t) => `[${mark[t.status]}] ${t.content}`).join('\n')}`,
      meta: { todos },
    };
  },
};

module.exports = { webFetch, todoWrite, htmlToText, normalizeTodos, normStatus };
