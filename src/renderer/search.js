// The search window (⌘K): chats, coding sessions, projects and scheduled tasks, with recents and actions.
import { h, $, icon, add, fill, fuzzy, debounce } from './util.js';
import { openMenu, closeMenu, menuIsOpen } from './menu.js';

export const TABS = [
  { id: 'all', label: 'All' },
  { id: 'chats', label: 'Chats' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'projects', label: 'Projects' },
  { id: 'scheduled', label: 'Scheduled' },
];

export const DATES = [
  { id: 'any', label: 'Any time', ms: 0 },
  { id: 'day', label: 'Past day', ms: 86400e3 },
  { id: 'week', label: 'Past week', ms: 7 * 86400e3 },
  { id: 'month', label: 'Past month', ms: 30 * 86400e3 },
];

/** The tab `dir` steps (-1 or 1) from `id`, wrapping around. */
export function stepTab(id, dir) {
  const i = TABS.findIndex((t) => t.id === id);
  return TABS[(i + dir + TABS.length) % TABS.length].id;
}

/** Earliest update time a date filter lets through (0 for any time). */
export function sinceFor(dateId, now = Date.now()) {
  const d = DATES.find((x) => x.id === dateId);
  return d?.ms ? now - d.ms : 0;
}

/**
 * Sessions and chats by when they were last opened here or last changed, most recent first.
 * @param {Array} sessions  sidebar list ({ id, kind, projectId, updatedAt })
 * @param {object} opened   id -> time it was last opened on this device
 * @param {object} [o]  { tab: 'all'|'chats'|'sessions', projectId, since, limit }
 */
export function recentSessions(sessions, opened = {}, o = {}) {
  const at = (s) => Math.max(opened[s.id] || 0, s.updatedAt || 0);
  return sessions
    .filter((s) => (o.tab === 'chats' ? s.kind === 'chat' : o.tab === 'sessions' ? s.kind !== 'chat' : true))
    .filter((s) => !o.projectId || (s.kind !== 'chat' && s.projectId === o.projectId))
    .filter((s) => !o.since || at(s) >= o.since)
    .sort((a, b) => at(b) - at(a))
    .slice(0, o.limit || 8);
}

/** Remember that a session was opened now; keeps the newest `max` entries. */
export function markOpened(opened, id, now = Date.now(), max = 200) {
  const next = { ...opened, [id]: now };
  const ids = Object.keys(next);
  if (ids.length > max) for (const k of ids.sort((a, b) => next[a] - next[b]).slice(0, ids.length - max)) delete next[k];
  return next;
}

/** Split text into plain and matched pieces: [{ text, hit }]. Ranges are [start, end] pairs. */
export function segments(text, ranges = []) {
  text = String(text ?? '');
  const out = [];
  let at = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (a < at || b <= a || b > text.length) continue;
    if (a > at) out.push({ text: text.slice(at, a), hit: false });
    out.push({ text: text.slice(a, b), hit: true });
    at = b;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}

/** Ranges of a plain substring match of `q` in `text` (for local lists like actions). */
export function localRanges(text, q) {
  const low = String(text).toLowerCase(), out = [];
  for (const w of String(q).toLowerCase().split(/\s+/).filter(Boolean)) {
    const i = low.indexOf(w);
    if (i >= 0) out.push([i, i + w.length]);
  }
  return out;
}

/** What Tab ("Compose") starts from a tab: a chat, or a coding session. */
export function composeKind(tab, area) {
  if (tab === 'chats') return 'chat';
  if (tab === 'sessions' || tab === 'projects' || tab === 'scheduled') return 'code';
  return area === 'chat' ? 'chat' : 'code';
}

const OPENED_KEY = 'operator.opened';
export function loadOpened() { try { return JSON.parse(localStorage.getItem(OPENED_KEY)) || {}; } catch { return {}; } }
export function noteOpened(id) { try { localStorage.setItem(OPENED_KEY, JSON.stringify(markOpened(loadOpened(), id))); } catch {} }

const hl = (text, ranges) => segments(text, ranges).map((p) => (p.hit ? h('mark', p.text) : p.text));

/**
 * Open the search window.
 * @param {object} o
 * @param o.api, o.mod ('⌘' or 'Ctrl+'), o.area ('chat'|'code'), o.initial (query)
 * @param {() => Array} o.sessions   the sidebar's session list
 * @param {() => Array} o.projects
 * @param {(s) => string} o.projectName
 * @param {(id) => string|null} o.activity  'waiting' | 'running' | 'background' | null
 * @param {(id) => Promise} o.openSession
 * @param {(p) => Promise} o.openProject
 * @param {(t) => void} o.openTask
 * @param {(kind: 'chat'|'code', text: string, projectId?: string) => Promise} o.compose
 * @param {Array} o.actions  [{ label, icon, kbd, tabs?: [...], run }]
 * @param {(anchor, item, opts) => void} o.rowMenu  the row's actions menu (opts.rename starts renaming here)
 * @param {(kind, id, title) => Promise} o.rename  kind: 'chat' | 'session' | 'project'
 */
export function openSearch(o) {
  if ($('.search-modal')) { $('.search-modal input')?.focus(); return; }
  let tab = 'all', projectId = '', date = 'any', sel = 0, rows = [], seq = 0, tasks = null, renaming = null;
  let found = null; // last search results (null while the query is empty)

  const input = h('input.sw-input', { placeholder: 'Search', spellcheck: false, autocomplete: 'off', 'aria-label': 'Search', value: o.initial || '' });
  const tabsEl = h('div.sw-tabs', { role: 'tablist' });
  const projBtn = h('button.sw-filter', { title: 'Filter by project (/)', on: { click: () => projectFilter() } });
  const dateBtn = h('button.sw-filter', { title: 'Filter by date', on: { click: () => dateFilter() } });
  const list = h('div.sw-list', { role: 'listbox' });
  const key = (...k) => h('span.sw-keys', k.map((x) => h('kbd.sw-key', x)));
  const foot = h('div.sw-foot',
    h('span.sw-hint', 'Close', key('Esc')),
    h('span.sw-hint.sw-opt', 'Change type', key('←', '→')),
    h('span.sw-hint.sw-opt', 'Filters', key('/')),
    h('span.sw-hint', 'Actions', key('⌥', '↵')),
    h('span.sw-spacer'),
    h('span.sw-hint', 'Compose', key('Tab')));
  const modal = h('div.modal.search-modal', { role: 'dialog', 'aria-label': 'Search' },
    h('div.sw-head', input, h('button.btn.btn-icon.sw-close', { title: 'Close (Esc)', on: { click: () => close() } }, icon('x'))),
    h('div.sw-bar', tabsEl, h('div.sw-filters', projBtn, dateBtn)),
    list, foot);
  const back = h('div.modal-backdrop.search-backdrop', { on: { mousedown: (e) => { if (e.target === back) close(); } } }, modal);

  function close() { closeMenu(); back.remove(); o.onClose?.(); }

  // ---------------------------------------------------------------- data
  const q = () => input.value.trim();
  const since = () => sinceFor(date);

  const runSearch = debounce(async () => {
    const mine = ++seq;
    if (!q()) { found = null; draw(); return; }
    try {
      const r = await o.api.search.query(q(), { type: tab, projectId: projectId || undefined, since: since() || undefined, limit: tab === 'all' ? 6 : 60 });
      if (mine !== seq) return;
      found = r;
    } catch (err) { if (mine === seq) found = { error: err.message }; }
    sel = 0; draw();
  }, 90);
  const refresh = () => { if (q()) { seq++; runSearch(); } else { found = null; sel = 0; draw(); } };

  async function loadTasks() {
    try { tasks = await o.api.scheduled.list(); } catch { tasks = []; }
    if (!q()) draw();
  }

  // ---------------------------------------------------------------- rows
  const projName = (id) => o.projects().find((p) => p.id === id)?.name || '';

  function sessionRow(s, r) {
    const chat = s.kind === 'chat';
    return {
      key: 's:' + s.id, item: { ...s, kind: s.kind }, kind: chat ? 'chat' : 'session', icon: chat ? 'chat' : 'code',
      title: s.title || 'Untitled', titleRanges: r?.titleRanges, sub: chat ? 'Chat' : o.projectName(s) || projName(s.projectId),
      snippet: r?.snippet, dot: o.activity(s.id), menu: true, rename: true,
      run: () => o.openSession(s.id),
    };
  }
  const projectRow = (p, r) => ({
    key: 'p:' + p.id, item: p, kind: 'project', icon: 'folder', title: p.name || r?.title, titleRanges: r?.titleRanges,
    sub: p.cwd, subRanges: r?.pathRanges, menu: true, rename: true, run: () => o.openProject(p),
  });
  const taskRow = (t, r) => ({
    key: 't:' + t.id, item: t, kind: 'task', icon: 'clock', title: t.name || r?.title, titleRanges: r?.titleRanges,
    sub: [t.describe, t.enabled === false ? 'Off' : ''].filter(Boolean).join(' · '), snippet: r?.snippet, menu: true, run: () => o.openTask(t),
  });
  const actionRow = (a, ranges) => ({ key: 'a:' + a.label, kind: 'action', icon: a.icon || 'plus', title: a.label, titleRanges: ranges, kbd: a.kbd, run: a.run });

  function build() {
    const sections = [];
    const sessions = o.sessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const actions = o.actions.filter((a) => !a.tabs || a.tabs.includes(tab));
    if (!found) {
      if (tab === 'all' || tab === 'chats' || tab === 'sessions') {
        const rec = recentSessions(sessions, loadOpened(), { tab, projectId, since: since(), limit: tab === 'all' ? 8 : 30 });
        sections.push({ title: 'Recents', rows: rec.map((s) => sessionRow(s)), empty: projectId || date !== 'any' ? 'Nothing matches these filters' : tab === 'chats' ? 'No chats yet' : 'No sessions yet' });
      } else if (tab === 'projects') {
        sections.push({ title: 'Projects', rows: o.projects().filter((p) => !projectId || p.id === projectId).map((p) => projectRow(p)), empty: 'No projects yet' });
      } else if (tab === 'scheduled') {
        const ts = (tasks || []).filter((t) => !projectId || t.projectId === projectId);
        sections.push({ title: 'Scheduled tasks', rows: ts.map((t) => taskRow(t)), empty: tasks ? 'No scheduled tasks yet' : 'Loading…' });
      }
      sections.push({ title: 'Actions', rows: actions.map((a) => actionRow(a)) });
      return sections;
    }
    if (found.error) return [{ title: 'Search', rows: [], empty: found.error }];
    // A listed session carries the sidebar's details (project name, pinned); fall back to the result's own.
    const sess = (r) => sessionRow({ ...r, ...(byId.get(r.id) || {}) }, r);
    // The area you are in comes first.
    const kinds = [['Chats', found.chats], ['Sessions', found.sessions]];
    if (o.area !== 'chat') kinds.reverse();
    for (const [title, list] of kinds) if (list.length) sections.push({ title, rows: list.map(sess) });
    if (found.projects.length) sections.push({ title: 'Projects', rows: found.projects.map((r) => projectRow(o.projects().find((p) => p.id === r.id) || { id: r.id, name: r.title, cwd: r.cwd }, r)) });
    if (found.scheduled.length) sections.push({ title: 'Scheduled', rows: found.scheduled.map((r) => taskRow((tasks || []).find((t) => t.id === r.id) || { id: r.id, name: r.title, describe: r.describe, enabled: r.enabled }, r)) });
    const acts = tab === 'all' ? actions.map((a) => [a, fuzzy(q(), a.label)]).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]).map(([a]) => actionRow(a, localRanges(a.label, q()))) : [];
    if (!sections.length) sections.push({ title: 'Results', rows: [], empty: `No results for “${q()}”` });
    if (acts.length) sections.push({ title: 'Actions', rows: acts });
    return sections;
  }

  // ---------------------------------------------------------------- drawing
  function drawTabs() {
    fill(tabsEl, TABS.map((t) => h('button.sw-tab' + (t.id === tab ? '.on' : ''), {
      role: 'tab', 'aria-selected': String(t.id === tab), tabIndex: -1,
      on: { mousedown: (e) => e.preventDefault(), click: () => setTab(t.id) },
    }, t.label)));
    const p = o.projects().find((x) => x.id === projectId);
    fill(projBtn, icon('folder'), h('span', p ? p.name : 'Any project'), icon('chevron', 'sw-caret'));
    projBtn.classList.toggle('on', !!p);
    fill(dateBtn, icon('calendar'), h('span', DATES.find((d) => d.id === date).label), icon('chevron', 'sw-caret'));
    dateBtn.classList.toggle('on', date !== 'any');
    // Projects and tasks have no dates; chats have no project.
    dateBtn.hidden = tab === 'projects' || tab === 'scheduled';
    projBtn.hidden = tab === 'chats';
  }

  function draw() {
    drawTabs();
    const sections = build();
    rows = sections.flatMap((s) => s.rows);
    sel = Math.max(0, Math.min(sel, rows.length - 1));
    const frag = document.createDocumentFragment();
    let i = 0;
    for (const s of sections) {
      add(frag, h('div.sw-section', s.title));
      if (!s.rows.length && s.empty) add(frag, h('div.sw-empty', s.empty));
      for (const r of s.rows) add(frag, rowEl(r, i++));
    }
    fill(list, frag);
    list.querySelector('.sw-row.sel')?.scrollIntoView({ block: 'nearest' });
  }

  function rowEl(r, i) {
    const on = i === sel;
    const editing = renaming === r.key;
    const title = editing
      ? h('input.sw-rename', { value: r.title, spellcheck: false, 'aria-label': 'Name', on: { keydown: (e) => renameKey(e, r), blur: () => finishRename(r, true), mousedown: (e) => e.stopPropagation(), click: (e) => e.stopPropagation() } })
      : h('span.sw-title', hl(r.title, r.titleRanges));
    const el = h('div.sw-row' + (on ? '.sel' : '') + '.sw-' + r.kind, {
      role: 'option', 'aria-selected': String(on), 'data-key': r.key,
      title: r.dot === 'waiting' ? 'Needs your approval' : r.dot === 'running' ? 'Working…' : null,
      on: {
        mousemove: () => { if (sel !== i && !renaming) { sel = i; mark(); } },
        mousedown: (e) => { if (!e.target.closest('.sw-more')) e.preventDefault(); },
        click: (e) => { if (!e.target.closest('.sw-more') && !editing) choose(r); },
        contextmenu: (e) => { if (r.menu) { e.preventDefault(); sel = i; mark(); rowMenu(r, el); } },
      },
    },
      h('span.sw-icon', icon(r.icon), r.dot ? h('span.sw-dot.' + r.dot) : null),
      h('div.sw-main',
        h('div.sw-line', title, r.sub ? h('span.sw-sub', ' · ', hl(r.sub, r.subRanges)) : null),
        r.snippet?.text ? h('div.sw-snippet', r.snippet.role === 'user' ? h('span.sw-who', 'You: ') : null, hl(r.snippet.text, r.snippet.ranges)) : null),
      r.kbd ? h('span.sw-kbd', r.kbd) : null,
      h('span.sw-tail',
        r.menu ? h('button.btn.btn-icon.sw-more', { title: 'Actions (⌥↵)', tabIndex: -1, on: { mousedown: (e) => e.preventDefault(), click: (e) => { e.stopPropagation(); sel = i; mark(); rowMenu(r, e.currentTarget); } } }, icon('more')) : null,
        h('span.sw-enter', '↵')));
    return el;
  }

  /** Move the highlight without rebuilding the list. */
  function mark() {
    list.querySelectorAll('.sw-row').forEach((el, i) => { el.classList.toggle('sel', i === sel); el.setAttribute('aria-selected', String(i === sel)); });
    list.querySelector('.sw-row.sel')?.scrollIntoView({ block: 'nearest' });
  }

  // ---------------------------------------------------------------- actions
  function setTab(id) {
    if (id === tab) return;
    tab = id; sel = 0;
    if ((tab === 'scheduled' || tab === 'all') && !tasks) loadTasks();
    if (tab === 'chats') projectId = '';
    refresh();
    input.focus();
  }

  async function choose(r) {
    if (!r) return;
    close();
    try { await r.run(); } catch (err) { o.toast?.(err.message, true); }
  }

  function rowMenu(r, anchor) {
    const after = () => setTimeout(() => { if (back.isConnected) { if (r.kind === 'task') loadTasks(); refresh(); input.focus(); } }, 250);
    o.rowMenu(anchor || list.querySelector('.sw-row.sel .sw-more') || list.querySelector('.sw-row.sel'), r.kind, r.item, {
      rename: r.rename ? () => startRename(r) : null,
      open: () => choose(r),
      close,
      onClose: after,
    });
  }

  function startRename(r) {
    renaming = r.key;
    draw();
    const el = list.querySelector('.sw-rename');
    el?.focus(); el?.select();
  }
  function renameKey(e, r) {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finishRename(r, true); }
    else if (e.key === 'Escape') { e.preventDefault(); finishRename(r, false); }
  }
  async function finishRename(r, save) {
    if (renaming !== r.key) return;
    const el = list.querySelector('.sw-rename');
    const t = el?.value.trim();
    renaming = null;
    if (save && t && t !== r.title) { try { await o.rename(r.kind, r.item.id, t); } catch (err) { o.toast?.(err.message, true); } }
    refresh();
    input.focus();
  }

  function projectFilter() {
    openMenu(projBtn, {
      alignLeft: true, width: 260, search: o.projects().length > 6, searchPlaceholder: 'Find a project…',
      items: () => [
        { label: 'Any project', checked: !projectId, onSelect: () => { projectId = ''; refresh(); } },
        ...o.projects().map((p) => ({ section: 'Projects', label: p.name, checked: p.id === projectId, onSelect: () => { projectId = p.id; if (tab === 'chats') tab = 'sessions'; refresh(); } })),
      ],
      onClose: () => setTimeout(() => back.isConnected && input.focus()),
    });
  }
  function dateFilter() {
    openMenu(dateBtn, {
      alignLeft: true, width: 180,
      items: () => DATES.map((d) => ({ label: d.label, checked: d.id === date, onSelect: () => { date = d.id; refresh(); } })),
      onClose: () => setTimeout(() => back.isConnected && input.focus()),
    });
  }

  async function compose() {
    const text = input.value.trim();
    close();
    try { await o.compose(composeKind(tab, o.area), text, projectId || undefined); } catch (err) { o.toast?.(err.message, true); }
  }

  // ---------------------------------------------------------------- keys
  input.addEventListener('input', () => { sel = 0; refresh(); });
  modal.addEventListener('keydown', (e) => {
    if (menuIsOpen() || renaming) return; // the open menu or the rename field has the keys
    const mod = e.metaKey || e.ctrlKey;
    const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
    const atEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (mod && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); input.focus(); input.select(); }
    else if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); sel = Math.min(sel + 1, rows.length - 1); mark(); }
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); sel = Math.max(sel - 1, 0); mark(); }
    else if (e.key === 'Enter' && e.altKey) { e.preventDefault(); const r = rows[sel]; if (r?.menu) rowMenu(r); }
    else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); choose(rows[sel]); }
    else if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); compose(); }
    else if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); setTab(stepTab(tab, -1)); }
    else if (e.key === 'ArrowLeft' && !mod && !e.shiftKey && (!input.value || atStart)) { e.preventDefault(); setTab(stepTab(tab, -1)); }
    else if (e.key === 'ArrowRight' && !mod && !e.shiftKey && (!input.value || atEnd)) { e.preventDefault(); setTab(stepTab(tab, 1)); }
    else if (e.key === '/' && !input.value && !mod) { e.preventDefault(); if (tab === 'chats') dateFilter(); else projectFilter(); }
    else return;
    e.stopPropagation();
  });

  add($('#modal-root'), back);
  loadTasks();
  refresh();
  input.focus();
  input.select();
  return { close };
}
