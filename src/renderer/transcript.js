// Transcript rendering: messages, streaming assistant output, tool cards,
// diffs and permission prompts. Keyed DOM updates for performance.
import { h, icon, escapeHtml, fmtDuration, textOf, relTime, fill, add } from './util.js';
import { renderMarkdown, renderStreaming, streamBlocks } from './markdown.js';
import { highlightCode, splitHtmlLines, langForPath, whenLanguage } from './highlight.js';
import { highlightShell } from './shell-highlight.js';
import { splitTrailer, outputKind, diffHtml } from './output-kind.js';

const TOOL_ICONS = {
  read_file: 'file', write_file: 'edit', edit_file: 'edit', list_dir: 'folder', glob: 'search', grep: 'search',
  bash: 'terminal', bash_output: 'terminal', kill_shell: 'terminal', web_fetch: 'globe', web_search: 'search', deep_research: 'globe', todo_write: 'list', task: 'bot',
  gmail_search: 'mail', gmail_read: 'mail', gmail_list_labels: 'mail', gmail_list_drafts: 'mail', gmail_create_draft: 'mail', gmail_send: 'send', gmail_send_draft: 'send', gmail_modify: 'mail',
  github_repo: 'branch', github_list_issues: 'branch', github_list_pull_requests: 'branch', github_read: 'branch', github_pull_request_files: 'branch', github_checks: 'branch', github_create_issue: 'branch', github_comment: 'branch', github_create_pull_request: 'branch', github_review_pull_request: 'branch', github_merge_pull_request: 'branch', github_update_issue: 'branch',
  calendar_list_calendars: 'calendar', calendar_list_events: 'calendar', calendar_get_event: 'calendar', calendar_free_busy: 'calendar', calendar_create_event: 'calendar', calendar_update_event: 'calendar', calendar_delete_event: 'calendar', calendar_respond: 'calendar',
  list_scheduled_tasks: 'clock', create_scheduled_task: 'clock', update_scheduled_task: 'clock', delete_scheduled_task: 'clock', run_scheduled_task: 'clock',
  browser_navigate: 'globe', browser_screenshot: 'image', browser_read_page: 'eye', browser_find: 'search', browser_click: 'globe', browser_type: 'edit', browser_key: 'globe', browser_scroll: 'globe', browser_form_input: 'edit', browser_get_text: 'eye', browser_javascript: 'terminal', browser_logs: 'list', browser_tabs: 'globe', browser_resize: 'globe',
};
const TOOL_LABELS = {
  read_file: 'Read', write_file: 'Write', edit_file: 'Edit', list_dir: 'List', glob: 'Glob', grep: 'Grep',
  bash: 'Bash', bash_output: 'Shell output', kill_shell: 'Kill shell', web_fetch: 'Fetch', web_search: 'Web search', deep_research: 'Research', todo_write: 'Tasks', task: 'Agent',
  gmail_search: 'Search mail', gmail_read: 'Read email', gmail_list_labels: 'Gmail labels', gmail_list_drafts: 'Drafts', gmail_create_draft: 'Draft email', gmail_send: 'Send email', gmail_send_draft: 'Send draft', gmail_modify: 'Organize mail',
  github_repo: 'Repository', github_list_issues: 'Issues', github_list_pull_requests: 'Pull requests', github_read: 'Read', github_pull_request_files: 'PR files', github_checks: 'Checks', github_create_issue: 'New issue', github_comment: 'Comment', github_create_pull_request: 'Open PR', github_review_pull_request: 'Review', github_merge_pull_request: 'Merge', github_update_issue: 'Update issue',
  calendar_list_calendars: 'Calendars', calendar_list_events: 'Events', calendar_get_event: 'Event', calendar_free_busy: 'Free/busy', calendar_create_event: 'New event', calendar_update_event: 'Update event', calendar_delete_event: 'Delete event', calendar_respond: 'RSVP',
  list_scheduled_tasks: 'Scheduled tasks', create_scheduled_task: 'Schedule', update_scheduled_task: 'Update schedule', delete_scheduled_task: 'Delete schedule', run_scheduled_task: 'Run task',
  browser_navigate: 'Open page', browser_screenshot: 'Screenshot', browser_read_page: 'Read page', browser_find: 'Find on page', browser_click: 'Click', browser_type: 'Type', browser_key: 'Press keys', browser_scroll: 'Scroll', browser_form_input: 'Fill field', browser_get_text: 'Page text', browser_javascript: 'Run JavaScript', browser_logs: 'Page logs', browser_tabs: 'Tabs', browser_resize: 'Viewport',
};
const MAX_PROGRESS = 60000;

function safeParse(s) { try { return JSON.parse(s || '{}'); } catch { return null; } }

// One-line summary for a tool card. Arguments may be partial (still streaming) or
// missing entirely, so every field is optional and nothing renders as "undefined".
function summarize(name, args) {
  if (!args || typeof args !== 'object') return '';
  const s = (v) => (v == null ? '' : String(v));
  const inPath = args.path ? `  in ${args.path}` : '';
  switch (name) {
    case 'read_file': return args.path ? s(args.path) + (args.offset ? `:${args.offset}${args.limit ? '-' + (Number(args.offset) + Number(args.limit)) : ''}` : '') : '';
    case 'write_file': case 'edit_file': return s(args.path);
    case 'list_dir': return s(args.path) || '.';
    case 'glob': return args.pattern ? s(args.pattern) + inPath : '';
    case 'grep': return args.pattern ? `${args.pattern}${args.glob ? `  ${args.glob}` : ''}${inPath}` : '';
    case 'bash': return s(args.description || args.command);
    case 'bash_output': case 'kill_shell': return s(args.shell_id);
    case 'web_fetch': return s(args.url);
    case 'web_search': return s(args.query);
    case 'deep_research': return s(args.question);
    case 'task': return s(args.description);
    case 'gmail_search': return s(args.query) || 'recent mail';
    case 'gmail_read': return args.thread_id ? `thread ${args.thread_id}` : s(args.message_id);
    case 'gmail_list_drafts': return s(args.draft_id);
    case 'gmail_list_labels': return '';
    case 'gmail_create_draft': case 'gmail_send': return [args.to || (args.reply_to_message_id ? 'reply' : ''), args.subject].filter(Boolean).join(' · ');
    case 'gmail_send_draft': return s(args.draft_id);
    case 'gmail_modify': return `${s(args.action)}${Array.isArray(args.message_ids) ? ` · ${args.message_ids.length} message${args.message_ids.length === 1 ? '' : 's'}` : ''}`;
    case 'github_repo': return s(args.repo);
    case 'github_list_issues': return s(args.query) || [args.state, args.labels].filter(Boolean).join(' ') || 'open';
    case 'github_list_pull_requests': return s(args.head) || s(args.state) || 'open';
    case 'github_read': case 'github_pull_request_files': case 'github_comment': case 'github_merge_pull_request': case 'github_update_issue': return args.number != null ? `#${args.number}${args.repo ? `  ${args.repo}` : ''}` : '';
    case 'github_checks': return args.number != null ? `#${args.number}` : s(args.ref) || 'current branch';
    case 'github_create_issue': case 'github_create_pull_request': return s(args.title);
    case 'github_review_pull_request': return args.number != null ? `#${args.number} ${s(args.event).toLowerCase().replace('_', ' ')}` : '';
    case 'calendar_list_events': return s(args.query) || [args.time_min, args.time_max].filter(Boolean).join(' → ') || 'next 7 days';
    case 'calendar_create_event': case 'calendar_update_event': return [args.summary, args.start].filter(Boolean).join(' · ') || s(args.event_id);
    case 'calendar_get_event': case 'calendar_delete_event': return s(args.event_id);
    case 'calendar_respond': return s(args.response);
    case 'calendar_free_busy': return [args.time_min, args.time_max].filter(Boolean).join(' → ');
    case 'list_scheduled_tasks': return '';
    case 'create_scheduled_task': return [args.name, args.schedule && `${args.schedule}${args.time ? ` ${args.time}` : ''}${args.cron ? ` ${args.cron}` : ''}`].filter(Boolean).join(' · ');
    case 'update_scheduled_task': case 'delete_scheduled_task': case 'run_scheduled_task': return s(args.task_id);
    case 'browser_navigate': return s(args.url);
    case 'browser_read_page': return args.filter === 'interactive' ? 'interactive elements' : '';
    case 'browser_find': return s(args.query);
    case 'browser_click': return [args.action && args.action !== 'click' ? args.action.replace('_', ' ') : '', args.ref || (args.x != null ? `${args.x}, ${args.y}` : '')].filter(Boolean).join(' ');
    case 'browser_type': return [args.ref, args.text != null && `"${s(args.text).slice(0, 60)}"`].filter(Boolean).join('  ');
    case 'browser_key': return s(args.keys);
    case 'browser_scroll': return [args.direction, args.ref].filter(Boolean).join(' ');
    case 'browser_form_input': return args.ref ? `${args.ref} = ${JSON.stringify(args.value ?? '').slice(0, 60)}` : '';
    case 'browser_javascript': return s(args.code).split('\n')[0].slice(0, 80);
    case 'browser_logs': return [args.kind || 'console', args.only_errors && 'errors', args.pattern].filter(Boolean).join(' · ');
    case 'browser_tabs': return [args.action || 'list', args.tab, args.url].filter(Boolean).join(' ');
    case 'browser_resize': return [args.preset, args.width && `${args.width}×${args.height}`, args.color_scheme].filter(Boolean).join(' · ');
    case 'browser_screenshot': case 'browser_get_text': return '';
    case 'todo_write': return Array.isArray(args.todos) ? `${args.todos.filter((t) => t?.status === 'completed').length}/${args.todos.length} completed` : '';
    default: { const j = JSON.stringify(args); return j.length > 2 ? j.slice(0, 160) : ''; }
  }
}

/** An event as it will be after the change the user is approving. */
function renderCalendarPreview(c) {
  const changed = new Set(c.changed || []);
  const mark = (...k) => (k.some((x) => changed.has(x)) ? '.changed' : '');
  const row = (k, v, cls = '') => (v ? h('div.sp-row' + cls, h('span.sp-k', k), h('span.sp-v', v)) : null);
  return h('div.cal-preview' + (c.action === 'delete' ? '.del' : ''),
    h('div.cal-title' + mark('summary'), icon('calendar'), h('span', c.title)),
    row('When', c.when, mark('start', 'end')),
    row('Where', c.location, mark('location')),
    row('Calendar', c.calendar),
    c.meet ? row('Video', 'Google Meet link') : null,
    c.attendees.length ? row('Guests', c.attendees.join(', '), mark('attendees')) : null,
    c.attendees.length ? h('div.cal-notify' + (c.notify ? '.on' : ''), c.notify ? (c.action === 'delete' ? 'Guests will be told it’s cancelled.' : c.action === 'respond' ? 'The organizer will see your answer.' : 'Guests will get an email.') : 'Guests won’t be emailed.') : null,
    c.description && c.action !== 'delete' && c.action !== 'respond' ? h('div.sp-prompt' + mark('description'), c.description) : null);
}

/** What a GitHub post looks like before the user approves it. */
function renderGitHubPreview(g) {
  const fields = (g.fields || []).filter(([, v]) => v);
  return h('div.gh-preview',
    h('div.gh-head', icon('branch'), h('span.gh-repo', g.repo + (g.number ? `#${g.number}` : '')), g.title && g.action !== 'issue' && g.action !== 'pr' ? h('span.gh-sub', g.title) : null),
    g.title && (g.action === 'issue' || g.action === 'pr') ? h('div.gh-title', g.title) : null,
    fields.length ? h('div.gh-fields', fields.map(([k, v]) => h('div.sp-row', h('span.sp-k', k), h('span.sp-v', v)))) : null,
    g.body ? h('div.gh-body.assistant-text', { html: renderMarkdown(g.body) }) : (g.action === 'comment' || g.action === 'issue' ? h('div.gh-body.empty', '(no text)') : null));
}

/** What a scheduled-task approval shows: the task as it will be saved, and when it runs. */
function renderSchedulePreview(x) {
  const fmt = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const changed = new Set(x.changed || []);
  const mark = (...keys) => (keys.some((k) => changed.has(k)) ? '.changed' : '');
  const row = (k, v, cls = '') => (v ? h('div.sp-row' + cls, h('span.sp-k', k), h('span.sp-v', v)) : null);
  return h('div.sched-perm' + (x.action === 'delete' ? '.del' : ''),
    h('div.sp-head', icon('clock'), h('strong', x.name || 'Scheduled task'), x.enabled ? null : h('span.sp-tag', 'Paused')),
    row('When', x.describe, mark('schedule')),
    x.next?.length ? row('Next runs', x.next.map(fmt).join(' · '), mark('schedule')) : null,
    row('Project', x.project, mark('project')),
    row('Permissions', x.mode, mark('mode')),
    row('Model', x.model, mark('model')),
    row('Each run', x.sessionMode, mark('sessionMode')),
    x.action === 'delete' || x.action === 'run' ? null : h('div.sp-prompt' + mark('prompt'), x.prompt || ''));
}

/** Checklist for a task list; items that changed since `prev` are highlighted. */
export function renderTodoList(todos, prev) {
  const before = new Map((prev || []).map((t) => [t.content, t.status]));
  return h('div.todo-list', todos.map((t) => {
    const status = ['completed', 'in_progress', 'cancelled'].includes(t.status) ? t.status : 'pending';
    const changed = prev && before.get(t.content) !== t.status && !(status === 'pending' && !before.has(t.content) && prev.length === 0);
    return h(`div.todo.${status}${changed ? '.changed' : ''}`,
      h('span.box', status === 'completed' ? icon('check') : status === 'cancelled' ? icon('x') : null),
      h('span', t.content));
  }));
}

export function renderDiff(diffText, path, { limit = 1500 } = {}) {
  const wrap = h('div.diff');
  if (!diffText) { add(wrap, h('div.ln.hunk', 'No changes')); return wrap; }
  const lang = langForPath(path);
  // Parse hunks first, so each side (old: context+removed, new: context+added) is highlighted as one
  // block; that keeps multi-line comments and strings coloured correctly.
  const hunks = [];
  let cur = null, oldLn = 0, newLn = 0, count = 0, truncated = 0;
  const lines = diffText.split('\n');
  for (const line of lines) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    if (++count > limit) { truncated = lines.length - count; break; }
    if (line.startsWith('@@')) {
      const m = line.match(/-(\d+)(?:,\d+)? \+(\d+)/);
      if (m) { oldLn = +m[1]; newLn = +m[2]; }
      cur = { header: line, rows: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur) { cur = { header: null, rows: [] }; hunks.push(cur); }
    const t = line[0], body = line.slice(1);
    const kind = t === '+' ? 'add' : t === '-' ? 'del' : 'ctx';
    const n = kind === 'add' ? newLn++ : kind === 'del' ? oldLn++ : (oldLn++, newLn++);
    cur.rows.push({ kind, n, body });
  }
  let pending = false;
  const frag = document.createDocumentFragment();
  for (const hk of hunks) {
    if (hk.header) add(frag, h('div.ln.hunk', hk.header));
    const side = (kinds) => {
      const rows = hk.rows.filter((r) => kinds.includes(r.kind));
      const r = highlightCode(rows.map((x) => x.body).join('\n'), lang);
      if (r.pending) pending = true;
      const out = splitHtmlLines(r.html);
      const map = new Map();
      rows.forEach((row, i) => map.set(row, out[i] ?? ''));
      return map;
    };
    const newSide = side(['ctx', 'add']), oldSide = side(['del']);
    for (const row of hk.rows) {
      const html = row.kind === 'del' ? oldSide.get(row) : newSide.get(row);
      add(frag, h(`div.ln.${row.kind}`, h('span.n', String(row.n)), h('span.c', { html })));
    }
  }
  if (truncated) add(frag, h('div.ln.hunk', `… ${truncated} more lines`));
  add(wrap, frag);
  // Grammar still loading: redraw once it's available.
  if (pending) whenLanguage(lang, () => { if (wrap.isConnected) wrap.replaceWith(renderDiff(diffText, path, { limit })); });
  return wrap;
}

/** A file read by the agent ("  12\tcode" lines) as a numbered, highlighted code view. */
export function renderCodeView(text, path) {
  const wrap = h('div.diff.code-view');
  const nums = [], code = [], notes = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(\d+)\t(.*)$/);
    if (m && !notes.length) { nums.push(m[1]); code.push(m[2]); } else if (line.trim()) notes.push(line);
  }
  if (!nums.length) return null;
  const lang = langForPath(path);
  const r = highlightCode(code.join('\n'), lang, { auto: !lang });
  const lines = splitHtmlLines(r.html);
  const frag = document.createDocumentFragment();
  nums.forEach((n, i) => add(frag, h('div.ln.ctx', h('span.n', n), h('span.c', { html: lines[i] ?? '' }))));
  for (const note of notes) add(frag, h('div.ln.hunk', note));
  add(wrap, frag);
  if (r.pending) whenLanguage(lang, () => { if (wrap.isConnected) wrap.replaceWith(renderCodeView(text, path)); });
  return wrap;
}

/** A highlighted <pre> (shell commands, JSON). Re-highlights itself if the grammar was still loading. */
export function codePre(text, lang, cls = 'pre.out.hl') {
  const r = highlightCode(text, lang);
  const el = h(cls, { html: r.html });
  if (r.pending) whenLanguage(lang, () => { el.innerHTML = highlightCode(text, lang).html; });
  return el;
}

/** A shell command as shown on a tool card: "$ " prompt, highlighted, with a copy button. */
function commandBlock(cmd) {
  const btn = h('button.msg-act.cmd-copy', {
    title: 'Copy command', 'aria-label': 'Copy command',
    on: { click: (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(cmd).then(() => {
        fill(btn, icon('check')); btn.classList.add('copied');
        setTimeout(() => { fill(btn, icon('copy')); btn.classList.remove('copied'); }, 1200);
      }).catch(() => {});
    } },
  }, icon('copy'));
  return h('div.cmd-wrap', codePre(cmd, 'bash', 'div.cmd'), btn);
}

const looksJson = (t) => { const s = String(t).trim(); if (!/^[[{]/.test(s) || s.length > 200000) return false; try { JSON.parse(s); return true; } catch { return false; } };

/** grep content output ("path:line:text") with the matched code highlighted by file type. */
const researchCounts = (searches, pages) => [searches ? `${searches} search${searches === 1 ? '' : 'es'}` : '', pages > 0 ? `${pages} page${pages === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');

/** "Ran 2 commands, read a file" for a group of tool cards. */
function groupLabel(cards) {
  const kinds = [];
  const bump = (k) => { const e = kinds.find((x) => x.k === k); if (e) e.n++; else kinds.push({ k, n: 1 }); };
  for (const c of cards) {
    const n = c.name;
    if (n === 'bash' || n === 'bash_output' || n === 'kill_shell') bump('cmd');
    else if (n === 'read_file') bump('read');
    else if (n === 'edit_file' || n === 'write_file') bump('edit');
    else if (n === 'grep' || n === 'glob' || n === 'list_dir') bump('search');
    else if (n === 'web_fetch') bump('fetch');
    else if (n === 'web_search') bump('websearch');
    else if (n === 'deep_research') bump('research');
    else if (n.startsWith('browser_')) bump('browser');
    else if (n.startsWith('gmail_')) bump('mail');
    else if (n.startsWith('github_')) bump('github');
    else if (n.startsWith('calendar_')) bump('calendar');
    else bump('tool');
  }
  const one = (n, a, many) => (n === 1 ? a : `${n} ${many}`);
  const words = {
    cmd: (n) => `ran ${one(n, 'a command', 'commands')}`,
    read: (n) => `read ${one(n, 'a file', 'files')}`,
    edit: (n) => `edited ${one(n, 'a file', 'files')}`,
    search: (n) => `searched ${n === 1 ? 'the code' : `${n} times`}`,
    fetch: (n) => `fetched ${one(n, 'a page', 'pages')}`,
    websearch: (n) => `searched the web${n === 1 ? '' : ` ${n} times`}`,
    research: (n) => `researched ${one(n, 'a question', 'questions')}`,
    browser: (n) => `used the browser${n > 1 ? ` (${n} steps)` : ''}`,
    mail: () => 'checked mail',
    github: () => 'used GitHub',
    calendar: () => 'checked the calendar',
    tool: (n) => `used ${one(n, 'a tool', 'tools')}`,
  };
  const s = kinds.map((x) => words[x.k](x.n)).join(', ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The one-line summary in a tool row. A bash command without a description shows highlighted. */
function setSummary(el, name, args) {
  if (name === 'bash' && args && !args.description && args.command) {
    const line = String(args.command).split('\n')[0];
    el.classList.add('t-cmd');
    el.innerHTML = highlightShell(line.length > 300 ? line.slice(0, 300) : line) + (String(args.command).includes('\n') ? ' <span class="t-more">…</span>' : '');
    return;
  }
  el.classList.remove('t-cmd');
  el.textContent = summarize(name, args);
}

/**
 * A finished command's output: diffs, JSON, printed source files and search matches highlighted,
 * anything else as plain text, with Operator's status line ("Exit code: 1") dimmed underneath.
 * Returns { out, trailer } elements; `out` is what new output fades into.
 */
function renderCommandOutput(command, content, rerender) {
  const { body, trailer, exit } = splitTrailer(content);
  const kind = outputKind(command, body);
  let out = null;
  if (kind?.kind === 'diff') out = h('pre.out.hl.diff-out', { html: diffHtml(body) });
  else if (kind?.kind === 'json') { const t = body.trim(); out = h('pre.out.hl', { html: highlightCode(t.length < 200000 ? JSON.stringify(JSON.parse(t), null, 2) : t, 'json').html }); }
  else if (kind?.kind === 'code') {
    const lang = langForPath(kind.path);
    const r = lang ? highlightCode(body, lang) : null;
    if (r && !r.pending) out = h('pre.out.hl', { html: r.html });
    else if (r?.pending) whenLanguage(lang, rerender); // grammar loading: plain until it's ready
  } else if (kind?.kind === 'grep') out = renderGrepOutput(body);
  out ||= h('pre.out', body);
  const tr = trailer ? h('div.out-trailer' + (exit ? '.fail' : trailer.startsWith('Exit code') ? '' : '.fail'), trailer) : null;
  return { out, trailer: tr };
}

function renderGrepOutput(text) {
  const lines = String(text).split('\n');
  if (!lines.some((l) => /^[^:\n]+:\d+[:-]/.test(l))) return null;
  const wrap = h('div.grep-out');
  const pending = new Set();
  for (const line of lines.slice(0, 2000)) {
    const m = line.match(/^([^:\n]+):(\d+)([:-])(.*)$/);
    if (!m) { add(wrap, h('div.g-line.g-note', line)); continue; }
    const lang = langForPath(m[1]);
    const r = highlightCode(m[4], lang);
    if (r.pending) pending.add(lang);
    add(wrap, h('div.g-line' + (m[3] === '-' ? '.g-ctx' : ''), h('span.g-path', m[1]), h('span.g-ln', m[2]), h('span.g-code', { html: r.html })));
  }
  // Redraw once grammars that were still loading are ready.
  for (const lang of pending) whenLanguage(lang, () => { if (wrap.isConnected) { const again = renderGrepOutput(text); if (again) wrap.replaceWith(again); } });
  return wrap;
}

// ---------------------------------------------------------------- text fade-in
// The streaming message is re-rendered from markdown every frame, so new text
// is tracked by rendered-character offsets with the time it first appeared.
// Recent ranges are wrapped in spans whose negative animation-delay resumes
// the fade where it left off, so re-renders never restart it.
const FADE_MS = 500;
const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');

/** Runs `update`, then keeps `el` scrolled to its end if it was at (or near) the end before. */
function followTail(el, update) {
  const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  update();
  if (atEnd) el.scrollTop = el.scrollHeight;
}

// A code block's header ("JavaScript", "Copy") isn't streamed text: it must not count, or a label
// appearing would shift every offset after it and re-fade text that's already visible.
// Whitespace-only text (the newlines between blocks) is skipped too: wrapping it in a span would give
// the reply a trailing element that pushes the streaming cursor onto a line of its own.
const skipHead = { acceptNode: (n) => (!n.data.trim() || n.parentElement?.closest('.codeblock-head') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) };

// `st` holds one element's fade state ({ fades, end }); text and thinking each have their own.
// `root` is an element, or a list of nodes (one block of a streaming reply).
function fadeIn(root, st, grow) {
  if (!root || reduceMotion?.matches) return;
  const now = performance.now();
  const nodes = [];
  let total = 0;
  for (const r of Array.isArray(root) ? root : [root]) {
    if (r.nodeType === Node.TEXT_NODE) { if (r.data.trim()) { nodes.push([r, total]); total += r.data.length; } continue; }
    if (r.nodeType !== Node.ELEMENT_NODE) continue;
    const walker = document.createTreeWalker(r, NodeFilter.SHOW_TEXT, skipHead);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push([n, total]); total += n.data.length; }
  }
  const fades = (st.fades || []).filter((f) => now - f.t < FADE_MS && f.start < total);
  const prevEnd = Math.min(st.end ?? 0, total); // markup that resolved (e.g. "**" becoming bold) shortens the text
  if (grow && total > prevEnd) fades.push({ start: prevEnd, end: total, t: now });
  st.fades = fades;
  st.end = grow ? total : Math.max(st.end ?? 0, total);
  if (!fades.length) return;
  const first = fades[0].start;
  for (const [node, start] of nodes) {
    const end = start + node.data.length;
    if (end <= first) continue;
    const pieces = [];
    let pos = start;
    for (const f of fades) {
      const s = Math.max(f.start, pos), e = Math.min(f.end, end);
      if (e <= s) continue;
      if (s > pos) pieces.push(document.createTextNode(node.data.slice(pos - start, s - start)));
      const span = document.createElement('span');
      span.className = 'fade-in';
      span.style.animationDelay = `${Math.round(f.t - now)}ms`;
      span.textContent = node.data.slice(s - start, e - start);
      pieces.push(span);
      pos = e;
    }
    if (!pieces.length) continue;
    if (pos < end) pieces.push(document.createTextNode(node.data.slice(pos - start)));
    node.replaceWith(...pieces);
  }
}

/**
 * Render streaming markdown into `el` one top-level block at a time. Finished blocks keep their DOM
 * (no re-render, no restarted fade, no layout jump); only blocks whose source changed — normally
 * just the last one — are rebuilt. `st` persists between calls; `live` is false for the final render.
 */
/**
 * Where the streaming cursor goes: at the end of the last line of text (inside the last paragraph,
 * list item, table cell or code block), so it never takes a line of its own. A cursor after a
 * block element would add a line under lists, tables and code, then drop it when a paragraph
 * starts, making the reply grow and shrink as it streams.
 */
function caretHost(el) {
  const lastOf = (n) => { let c = n.lastChild; while (c && (c.nodeType === Node.COMMENT_NODE || (c.nodeType === Node.TEXT_NODE && !c.data.trim()))) c = c.previousSibling; return c; };
  let n = el;
  for (let depth = 0; depth < 12; depth++) {
    const last = lastOf(n);
    if (!last || last.nodeType !== Node.ELEMENT_NODE) return n;
    if (last.matches('.codeblock')) return last.querySelector('pre code') || n;
    if (last.matches('table')) { const rows = last.querySelectorAll('tr'); return rows[rows.length - 1]?.lastElementChild || n; }
    if (last.matches('hr, img, br, .fade-in, a, code, input')) return n;
    n = last;
  }
  return n;
}

function renderLive(el, src, st, { live = true, caret = false } = {}) {
  const blocks = streamBlocks(src, { live });
  if (!blocks) { el.innerHTML = live ? renderStreaming(src) : renderMarkdown(src); fadeIn(el, (st.whole ||= {}), true); st.blocks = null; return; }
  // Start over if the element was emptied or re-rendered some other way since last time.
  if (!st.blocks || st.blocks.some((b) => b.start.parentNode !== el)) { el.textContent = ''; st.blocks = []; }
  const old = st.blocks;
  // Keep the longest prefix of blocks that were finished last time and haven't changed. A block that
  // was rendered while still being written (or before its code grammar loaded) is redone once.
  let keep = 0;
  while (keep < old.length && keep < blocks.length && old[keep].raw === blocks[keep].raw && !old[keep].live && !old[keep].pending) keep++;
  // Each block starts at a comment marker (invisible to :first-child and to the fade); cut from the
  // first block that changed to the end.
  if (keep < old.length) { const m = old[keep].start; while (m.nextSibling) m.nextSibling.remove(); m.remove(); }
  const next = old.slice(0, keep);
  for (let i = keep; i < blocks.length; i++) {
    const html = blocks[i].html();
    const start = document.createComment('b');
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const nodes = [...tpl.content.childNodes];
    el.append(start, tpl.content);
    // The same block re-rendered with more text: carry its fades on so they continue where they were.
    const fade = old[i]?.fade || {};
    fadeIn(nodes, fade, true);
    next.push({ raw: blocks[i].raw, start, live: live && i === blocks.length - 1, pending: html.includes('data-pending-lang'), fade });
  }
  st.blocks = next;
  // The cursor is only ever in the last block, which is rebuilt on every update while live.
  if (live && caret) caretHost(el).append(Object.assign(document.createElement('span'), { className: 'stream-caret' }));
}

/** "https://www.example.com" -> "example.com" (site names in browser approvals). */
const siteName = (origin) => { try { const u = new URL(origin); return u.host.replace(/^www\./, ''); } catch { return 'this site'; } };

export class Transcript {
  constructor(root, scroller, { onPermission, onAction, onMessageAction, onRendered, readOnly = false }) {
    this.readOnly = readOnly; // a sub-agent's transcript: no edit, rewind or fork
    this.unfinished = 'cancelled'; // status of a saved tool call without a result ('running' while a sub-agent works)
    this.onMessageAction = onMessageAction;
    this.onRendered = onRendered; // a finished reply's HTML is in place (file links get checked)
    this.root = root;
    this.scroller = scroller;
    this.onPermission = onPermission;
    this.onAction = onAction;
    this.assistants = new Map(); // id -> {el, textEl, reasoningEl, text, reasoning, toolsEl}
    this.tools = new Map(); // toolCallId -> {el, ...}
    this.perms = new Map(); // requestId -> el
    this.pendingRender = new Set();
    this.raf = 0;
    this.view = 'normal';
    this.expandedTurns = new Set();
    this.stickToBottom = true;
    this.dynamic = false; // dynamic conversations: see setDynamic()
    this.older = null; // messages not rendered yet (dynamic): { items, toolMsgs }
    // If the chat area or its content changes size (cards opening, images loading)
    // while following the latest message, stay at the bottom.
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (this.stickToBottom) this.scroller.scrollTop = this.scroller.scrollHeight;
        // Not following: the reply grows below the view, so offer the jump once it's out of reach.
        else document.getElementById('jump-bottom')?.classList.toggle('hidden', this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 80);
      });
      ro.observe(scroller);
      ro.observe(root);
    }
    // Follow the latest message until the *user* scrolls away. Scroll events also fire when the
    // browser clamps the position (e.g. a tool card's body is rebuilt and briefly shrinks); those
    // must not stop following, so only recent wheel/touch/keyboard/scrollbar input can.
    // Scrolling up stops following at once, when the input happens: waiting for the scroll event
    // loses the race with streamed text, which pins the view back to the bottom first. Following
    // resumes when the user scrolls (or jumps) back down to the end.
    this.lastUserScroll = 0;
    this.userScrollDir = 0; // -1 up, 1 down: the direction of the user's latest scroll input
    const jump = () => document.getElementById('jump-bottom')?.classList.toggle('hidden', this.stickToBottom);
    const markUser = (dir = 0) => {
      this.lastUserScroll = Date.now();
      if (dir) this.userScrollDir = dir;
      if (dir < 0 && this.stickToBottom && scroller.scrollHeight > scroller.clientHeight) { this.stickToBottom = false; jump(); }
    };
    scroller.addEventListener('wheel', (e) => markUser(Math.sign(e.deltaY)), { passive: true });
    let touchY = null;
    scroller.addEventListener('touchstart', (e) => { touchY = e.touches[0]?.clientY ?? null; }, { passive: true });
    scroller.addEventListener('touchmove', (e) => {
      const y = e.touches[0]?.clientY;
      if (touchY != null && y != null && Math.abs(y - touchY) > 2) { markUser(y > touchY ? -1 : 1); touchY = y; } else markUser();
    }, { passive: true });
    scroller.addEventListener('mousedown', (e) => { if (e.offsetX >= scroller.clientWidth) markUser(-1); }); // grabbing the scrollbar
    document.addEventListener('keydown', (e) => {
      const t = e.target;
      const editable = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t?.isContentEditable;
      if (editable || e.metaKey || e.ctrlKey || e.altKey) return;
      if (['PageUp', 'Home', 'ArrowUp'].includes(e.key) || (e.key === ' ' && e.shiftKey)) markUser(-1);
      else if (['PageDown', 'End', 'ArrowDown', ' '].includes(e.key)) markUser(1);
    }, true);
    scroller.addEventListener('scroll', () => {
      const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const recent = Date.now() - this.lastUserScroll < 500;
      if (recent && this.userScrollDir < 0) { if (gap > 1) this.stickToBottom = false; } // still moving up: never re-pin
      else if (gap < 80) this.stickToBottom = true; // back at the end (or the browser clamped): follow again
      else if (recent) this.stickToBottom = false;
      else if (this.stickToBottom) requestAnimationFrame(() => { if (this.stickToBottom) this.scroller.scrollTop = this.scroller.scrollHeight; });
      document.getElementById('jump-bottom').classList.toggle('hidden', this.stickToBottom || gap < 80);
    }, { passive: true });
    root.addEventListener('click', (e) => {
      const copy = e.target.closest('[data-copy]');
      if (copy) {
        const code = copy.closest('.codeblock')?.querySelector('code')?.innerText ?? '';
        navigator.clipboard.writeText(code);
        copy.textContent = 'Copied';
        setTimeout(() => (copy.textContent = 'Copy'), 1200);
      }
    });
  }

  // ---------------------------------------------------------------- dynamic conversations
  // Long conversations open with only their latest messages; earlier ones are rendered as you
  // scroll up. Messages far outside the viewport are unloaded (content-visibility: hidden): the
  // browser skips their layout and painting, but they keep their state (open cards, edits). Unloaded
  // content is also out of the accessibility tree, so screen readers can't reach it.

  setDynamic(on) {
    on = !!on;
    if (on === this.dynamic) return;
    this.dynamic = on;
    if (on) this.watchVisibility();
    else {
      this.visObserver?.disconnect(); this.visObserver = null;
      this.mutObserver?.disconnect(); this.mutObserver = null;
      for (const el of this.root.querySelectorAll(':scope > .unloaded')) this.reload(el);
      this.loadAllOlder();
    }
  }

  watchVisibility() {
    if (typeof IntersectionObserver === 'undefined') return;
    // Keep a generous band (about two screens) loaded above and below the viewport.
    this.visObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) this.reload(e.target);
        else this.unload(e.target);
      }
    }, { root: this.scroller, rootMargin: '1800px 0px 1800px 0px' });
    for (const el of this.root.children) this.visObserver.observe(el);
    this.mutObserver = new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1 && n.parentNode === this.root) this.visObserver?.observe(n);
    });
    this.mutObserver.observe(this.root, { childList: true });
  }

  unload(el) {
    if (!this.dynamic || el.classList.contains('unloaded') || el.classList.contains('load-older')) return;
    if (el.contains(document.activeElement) || el.querySelector('.editing, textarea, .perm')) return; // never unload what you're using
    const hgt = el.offsetHeight;
    if (!hgt) return;
    el.style.containIntrinsicSize = `auto ${hgt}px`;
    el.classList.add('unloaded');
  }

  reload(el) {
    if (!el.classList.contains('unloaded')) return;
    el.classList.remove('unloaded');
    el.style.containIntrinsicSize = '';
  }

  /** Start index for the latest `count` items, moved back to the start of a turn. */
  batchStart(items, end, count) {
    let i = Math.max(0, end - count);
    while (i > 0 && !(items[i].role === 'user' && !items[i]._ui)) i--;
    return i;
  }

  renderOlder(batch) {
    const frag = document.createDocumentFragment();
    for (const m of batch) { const el = this.renderMessage(m, this.older.toolMsgs); if (el) add(frag, el); }
    return frag;
  }

  /** Render the next batch of earlier messages above the current ones, keeping the scroll position. */
  loadOlder() {
    if (!this.older?.items.length || this.loadingOlder) return;
    this.loadingOlder = true;
    const items = this.older.items;
    const start = this.batchStart(items, items.length, 30);
    const frag = this.renderOlder(items.splice(start));
    const sentinel = this.root.querySelector(':scope > .load-older');
    const before = this.scroller.scrollHeight, top = this.scroller.scrollTop;
    sentinel.after(frag);
    if (!items.length) { this.olderObserver?.disconnect(); sentinel.remove(); this.older = null; }
    else sentinel.textContent = `${items.length} earlier message${items.length === 1 ? '' : 's'}`;
    this.scroller.scrollTop = top + (this.scroller.scrollHeight - before);
    this.applyView();
    this.loadingOlder = false;
    // Still near the top (short batch): keep going on the next frame.
    if (this.older) requestAnimationFrame(() => { const r = this.root.querySelector(':scope > .load-older'); if (r && this.scroller.scrollTop < 1500) this.loadOlder(); });
  }

  /** Render everything that hasn't been yet (turning the setting off, or jumping to an old message). */
  loadAllOlder() {
    if (!this.older) return;
    const sentinel = this.root.querySelector(':scope > .load-older');
    const before = this.scroller.scrollHeight, top = this.scroller.scrollTop;
    sentinel.after(this.renderOlder(this.older.items.splice(0)));
    this.olderObserver?.disconnect();
    sentinel.remove();
    this.older = null;
    this.scroller.scrollTop = top + (this.scroller.scrollHeight - before);
    this.applyView();
  }

  clear() {
    this.olderObserver?.disconnect(); this.olderObserver = null;
    this.older = null;
    this.expandedTurns.clear();
    this.lastTodoList = null;
    this.root.textContent = '';
    this.assistants.clear();
    this.tools.clear();
    this.perms.clear();
    this.pendingRender.clear();
  }

  scrollToBottom(force) {
    if (force || this.stickToBottom) {
      this.scroller.scrollTop = this.scroller.scrollHeight;
      this.stickToBottom = true;
    }
  }

  /** Full render of a session's messages. */
  renderAll(messages, { pendingPermissions = [], keepScroll = false } = {}) {
    this.clear();
    const frag = document.createDocumentFragment();
    const toolMsgs = new Map();
    for (const m of messages) if (m.role === 'tool') toolMsgs.set(m.tool_call_id, m);
    let items = messages.filter((m) => m.role !== 'tool' && !m._hidden);
    // Dynamic conversations: long ones start with only their latest turns.
    if (this.dynamic && items.length > 80) {
      const start = this.batchStart(items, items.length, 40);
      if (start > 0) {
        this.older = { items: items.slice(0, start), toolMsgs };
        items = items.slice(start);
        const sentinel = h('div.load-older', { 'aria-hidden': 'true' }, `${start} earlier message${start === 1 ? '' : 's'}`);
        add(frag, sentinel);
        this.olderObserver = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) this.loadOlder(); }, { root: this.scroller, rootMargin: '1500px 0px 0px 0px' });
        requestAnimationFrame(() => requestAnimationFrame(() => { if (sentinel.isConnected) this.olderObserver?.observe(sentinel); }));
      }
    }
    for (const m of items) {
      const el = this.renderMessage(m, toolMsgs);
      if (el) add(frag, el);
    }
    add(this.root, frag);
    for (const p of pendingPermissions) this.showPermission(p);
    this.applyView();
    requestAnimationFrame(() => this.scrollToBottom(!keepScroll));
  }

  renderMessage(m, toolMsgs) {
    if (m.role === 'user') {
      if (m._ui === 'error') {
        return h('div.msg.msg-notice.error', { 'data-id': m._id }, h('div', m.content),
          h('div.notice-actions',
            h('button.btn.btn-sm', { on: { click: () => this.onAction?.('retry') } }, 'Retry'),
            h('button.btn.btn-sm', { on: { click: () => this.onAction?.('compact') } }, 'Compact & retry')));
      }
      if (m._ui === 'recap') return this.renderRecap(m);
      if (m._ui) return h(`div.msg.msg-notice.${m._ui}`, { 'data-id': m._id }, m.content);
      if (m._summary) {
        const body = h('div.assistant-text.hidden', { html: renderMarkdown(m.content), style: { fontSize: '13px', color: 'var(--text-2)', border: '1px solid var(--border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '14px' } });
        return h('div.msg', h('div.summary-divider', 'Conversation compacted', h('button', { on: { click: () => body.classList.toggle('hidden') } }, 'View summary')), body);
      }
      return this.renderUser(m);
    }
    if (m.role === 'assistant') {
      const a = this.createAssistant(m._id);
      this.finishAssistant(m._id, m, toolMsgs, false);
      return a.el;
    }
    return null;
  }

  // ---------------------------------------------------------------- transcript views
  //  verbose: every tool card and thinking block open
  //  normal:  tool cards collapsed to one line (the default)
  //  summary: only each turn's final reply; the steps behind it fold into a "N steps" toggle

  setView(view) {
    const prev = this.view;
    this.view = ['verbose', 'normal', 'summary'].includes(view) ? view : 'normal';
    if (prev === 'verbose' && this.view !== 'verbose') {
      for (const c of this.tools.values()) if (c.viewOpened && !c.userToggled) { c.el.classList.remove('open'); c.viewOpened = false; }
      for (const d of this.root.querySelectorAll('details.reasoning[data-view-open]:not([data-user-toggled])')) { d.open = false; delete d.dataset.viewOpen; }
    }
    this.applyView();
  }

  scheduleView() {
    if (this.viewRaf) return;
    this.viewRaf = requestAnimationFrame(() => { this.viewRaf = 0; this.applyView(); });
  }

  applyView() {
    const root = this.root;
    root.classList.remove('view-verbose', 'view-normal', 'view-summary');
    root.classList.add(`view-${this.view}`);
    this.applyGroups();
    root.querySelectorAll(':scope > .steps-toggle').forEach((x) => x.remove());
    root.querySelectorAll('.msg-assistant.step, .msg-assistant.final, .msg-assistant.expanded').forEach((x) => x.classList.remove('step', 'final', 'expanded'));
    if (this.view === 'verbose') {
      for (const c of this.tools.values()) {
        if (c.userToggled || c.el.classList.contains('preparing')) continue;
        if (!c.el.classList.contains('open')) { c.el.classList.add('open'); this.buildToolBody(c); }
        c.viewOpened = true;
      }
      for (const d of root.querySelectorAll('details.reasoning:not([open]):not([data-user-toggled])')) { d.open = true; d.dataset.viewOpen = '1'; }
      return;
    }
    if (this.view !== 'summary') return;
    // Group into turns: each starts at a user message.
    const turns = [];
    let cur = null;
    for (const el of root.children) {
      if (el.classList.contains('msg-user')) { cur = { key: el.dataset.id || String(turns.length), user: el, items: [] }; turns.push(cur); continue; }
      if (!cur) { cur = { key: 'start', items: [] }; turns.push(cur); }
      cur.items.push(el);
    }
    for (const t of turns) {
      const assistants = t.items.filter((x) => x.classList.contains('msg-assistant'));
      if (!assistants.length) continue;
      const hasText = (x) => !!x.querySelector(':scope > .assistant-text')?.textContent.trim();
      const final = [...assistants].reverse().find(hasText) || null;
      const steps = assistants.filter((x) => x !== final);
      const toolCount = assistants.reduce((n, x) => n + x.querySelectorAll('.tool').length, 0);
      const failed = assistants.reduce((n, x) => n + x.querySelectorAll('.tool.error').length, 0);
      const thoughts = assistants.reduce((n, x) => n + x.querySelectorAll('details.reasoning').length, 0);
      const msgCount = steps.filter(hasText).length;
      for (const s of steps) s.classList.add('step');
      if (final) final.classList.add('final');
      if (!steps.length && !toolCount && !thoughts) continue;
      const open = this.expandedTurns.has(t.key);
      if (open) assistants.forEach((x) => x.classList.add('expanded'));
      const parts = [];
      if (toolCount) parts.push(`${toolCount} tool call${toolCount === 1 ? '' : 's'}`);
      if (msgCount) parts.push(`${msgCount} message${msgCount === 1 ? '' : 's'}`);
      if (!toolCount && !msgCount && thoughts) parts.push('thinking');
      const toggle = h('button.steps-toggle' + (open ? '.open' : ''), {
        title: open ? 'Hide the steps behind this reply' : 'Show the steps behind this reply',
        on: { click: () => { open ? this.expandedTurns.delete(t.key) : this.expandedTurns.add(t.key); this.applyView(); } },
      }, icon('chevron', 'chev'), open ? 'Hide steps' : `${parts.join(', ')}`, failed ? h('span.steps-failed', `${failed} failed`) : null);
      const anchor = assistants[0];
      root.insertBefore(toggle, anchor);
    }
  }

  // ---------------------------------------------------------------- tool groups
  // Like Claude Code: back-to-back tool calls (no text or thinking between them, even across
  // assistant messages) fold under one line such as "Ran 2 commands, read a file". It opens
  // while a tool in it is running or waiting for approval, and remembers the user's choice.

  applyGroups() {
    this.groupOpen ||= new Map();
    this.groupHeads ||= new Map();
    const groups = [];
    let run = null, runMsg = null;
    const end = () => { if (run?.length) groups.push(run); run = null; runMsg = null; };
    for (const el of this.root.children) {
      if (!el.classList.contains('msg-assistant')) { end(); continue; }
      for (const part of el.children) {
        if (part.classList.contains('tools')) {
          for (const t of part.children) {
            if (!t.classList.contains('tool')) continue;
            const card = this.tools.get(t.dataset.tool);
            if (!card || card.name === 'todo_write' || card.name === 'task' || card.name === 'deep_research') { end(); continue; }
            run ||= [];
            run.push(card);
            runMsg = el;
          }
        } else if (part.classList.contains('tool-group-head') || part.classList.contains('msg-actions')) continue;
        else if (part.textContent.trim() || part.matches('details.reasoning')) end();
      }
    }
    end();
    const seen = new Set();
    for (const c of this.tools.values()) c.el.classList.remove('g-member', 'g-first', 'g-last', 'g-hidden', 'g-single');
    this.root.querySelectorAll('.msg-assistant.g-joined').forEach((x) => x.classList.remove('g-joined'));
    for (const cards of groups) {
      if (cards.length === 1) { cards[0].el.classList.add('g-single'); continue; }
      const key = cards[0].id;
      seen.add(key);
      // Folded unless the user opens it: the line shows what's running instead, so the chat doesn't jump.
      const now = cards.find((c) => c.status === 'running' || c.el.classList.contains('preparing') || (c.status === 'pending' && !c.final));
      const open = this.view === 'verbose' || !!this.groupOpen.get(key);
      let head = this.groupHeads.get(key);
      if (!head) {
        head = { label: h('span.g-label'), now: h('span.g-now'), failed: h('span.g-failed') };
        head.el = h('button.tool-group-head', { type: 'button', on: { click: () => { this.groupOpen.set(key, !head.el.classList.contains('open')); this.applyView(); } } },
          h('span.spinner.g-spin'), head.label, head.now, head.failed, icon('chevron', 'g-chev'));
        this.groupHeads.set(key, head);
      }
      head.label.textContent = groupLabel(cards);
      const failed = cards.filter((c) => c.status === 'error').length;
      head.failed.textContent = failed ? `${failed} failed` : '';
      head.el.classList.toggle('open', open);
      head.el.classList.toggle('busy', !!now);
      const nowText = now ? [now.name === 'bash' && now.args?.description ? '' : now.head.querySelector('.t-name')?.textContent, now.sumEl.textContent].filter(Boolean).join(' ') : '';
      if (head.now.textContent !== nowText) head.now.textContent = nowText;
      head.el.setAttribute('aria-expanded', String(open));
      const first = cards[0].el;
      if (head.el.nextSibling !== first) first.before(head.el);
      cards.forEach((c, i) => {
        c.el.classList.add('g-member');
        if (i === 0) c.el.classList.add('g-first');
        if (i === cards.length - 1) c.el.classList.add('g-last');
        // A tool waiting for approval shows on its own, with its prompt, even in a folded group.
        if (!open && c.status !== 'awaiting-approval') c.el.classList.add('g-hidden');
        // A group that spans messages reads as one block.
        const msg = c.el.closest('.msg-assistant');
        const next = cards[i + 1]?.el.closest('.msg-assistant');
        if (next && next !== msg) msg.classList.add('g-joined');
      });
    }
    for (const [key, head] of this.groupHeads) if (!seen.has(key)) { head.el.remove(); this.groupHeads.delete(key); }
  }

  /** Running sub-agents and background commands get a Stop button on their tool card. */
  setJobs(jobs = []) {
    const byCall = new Map(jobs.filter((j) => j.toolCallId).map((j) => [j.toolCallId, j]));
    for (const [id, card] of this.tools) {
      const job = byCall.get(id);
      const running = job?.status === 'running';
      if (running && !card.stopEl) {
        card.stopEl = h('button.t-stop', {
          title: job.kind === 'agent' ? 'Stop this sub-agent' : 'Stop this background command',
          on: { click: (e) => { e.stopPropagation(); card.stopEl.disabled = true; card.stopEl.textContent = 'Stopping…'; this.onAction?.('cancelJob', card.jobId); } },
        }, icon('stop'), 'Stop');
        card.statusEl.before(card.stopEl);
      }
      if (job) card.jobId = job.id;
      if (!running && card.stopEl) { card.stopEl.remove(); card.stopEl = null; }
      // A background job's card shows how it ended.
      if (job && !job.foreground && job.status !== 'running' && card.result) {
        const how = { done: 'finished', failed: 'failed', cancelled: 'stopped' }[job.status];
        const meta = `in background · ${job.id} · ${how}`;
        if (card.metaEl.textContent !== meta) card.metaEl.textContent = meta;
      }
    }
  }

  /** "Done" card after a task: summary, files changed and next-step chips. */
  renderRecap(m) {
    const r = m._recap || { summary: m.content, next: [], files: [] };
    const files = r.files || [];
    const added = files.reduce((n, f) => n + (f.added || 0), 0), removed = files.reduce((n, f) => n + (f.removed || 0), 0);
    const meta = [r.ms != null ? fmtDuration(r.ms) : null, r.tools ? `${r.tools} tool call${r.tools === 1 ? '' : 's'}` : null, r.errors ? `${r.errors} failed` : null].filter(Boolean).join(' · ');
    const fileList = files.length ? h('details.recap-files',
      h('summary', icon('chevron', 'chev'), `${files.length} file${files.length === 1 ? '' : 's'} changed `, h('span.add', `+${added}`), ' ', h('span.del', `-${removed}`)),
      h('div.recap-file-list', files.map((f) => h('div.recap-file', h('span.path', f.path), h('span', h('span.add', `+${f.added}`), ' ', h('span.del', `-${f.removed}`)))))) : null;
    return h('div.msg.msg-recap', { 'data-id': m._id },
      h('div.recap-head', h('span.recap-badge', icon('check'), 'Done'), meta ? h('span.recap-meta', meta) : null),
      h('div.recap-summary', r.summary || m.content),
      fileList,
      r.next?.length ? h('div.recap-next',
        h('div.recap-next-label', 'Next steps'),
        h('div.recap-chips', r.next.map((t) => h('button.recap-chip', { title: 'Put this in the message box', on: { click: () => this.onAction?.('prompt', t) } }, icon('sparkle'), h('span', t))))) : null);
  }

  renderUser(m, { queued } = {}) {
    const bubble = h('div.bubble');
    const text = m._display != null ? m._display : textOf(m.content);
    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(' ');
      add(bubble, h('span.slash', cmd), rest.length ? ' ' + rest.join(' ') : '');
    } else add(bubble, text);
    const files = (m._attachments || []).filter((a) => a.kind !== 'image');
    if (files.length) add(bubble, h('div.bubble-atts', files.map((a) => h('span.att-chip.att-sent', { title: a.path }, icon(a.kind === 'folder' ? 'folder' : 'file'), h('span.att-name', a.name)))));
    if (Array.isArray(m.content)) {
      for (const p of m.content) if (p.type === 'image_url') add(bubble, h('img', { src: p.image_url.url }));
    }
    const el = h('div.msg.msg-user' + (queued ? '.queued' : ''), { 'data-id': m._id }, bubble);
    if (!queued) add(el, this.readOnly ? h('div.msg-actions', this.timeEl(m)) : this.userActions(m, el));
    return el;
  }

  actionBtn(name, title, fn) {
    return h('button.msg-act', { title, on: { click: (e) => { e.stopPropagation(); fn(e.currentTarget); } } }, icon(name));
  }

  timeEl(m) {
    return h('span.msg-time', { 'data-ts': m._ts || '', title: m._ts ? new Date(m._ts).toLocaleString() : '' }, relTime(m._ts));
  }

  userActions(m, el) {
    const act = (a) => (anchor) => this.onMessageAction?.(a, m, { anchor, el });
    return h('div.msg-actions',
      this.timeEl(m),
      this.actionBtn('fork', 'Fork conversation from here', act('fork')),
      this.actionBtn('rewind', 'Rewind to before this message', act('rewind')),
      this.actionBtn('edit', 'Edit message', () => this.startEdit(m, el)),
      this.actionBtn('copy', 'Copy', act('copy')));
  }

  startEdit(m, el) {
    if (el.classList.contains('editing')) return;
    const original = textOf(m.content);
    const ta = h('textarea.edit-input', { spellcheck: true });
    ta.value = m._display != null ? m._display : original;
    const images = Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url') : [];
    const cancel = () => { el.classList.remove('editing'); editor.remove(); };
    const submit = () => {
      const text = ta.value.trim();
      if (!text && !images.length) return;
      cancel();
      this.onMessageAction?.('edit', m, { el, text, images });
    };
    const editor = h('div.msg-editor', ta,
      h('div.edit-bar', h('span.edit-hint', 'Sending rewinds the conversation (and file changes) to this point'),
        h('button.btn.btn-sm', { on: { click: cancel } }, 'Cancel'),
        h('button.btn.btn-sm.btn-primary', { on: { click: submit } }, 'Send')));
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    });
    el.classList.add('editing');
    add(el, editor);
    const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 400) + 'px'; };
    ta.addEventListener('input', fit);
    requestAnimationFrame(() => { fit(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
  }

  refreshTimes() {
    for (const t of this.root.querySelectorAll('.msg-time[data-ts]')) if (t.dataset.ts) t.textContent = relTime(+t.dataset.ts);
  }

  appendMessage(m) {
    if (m._hidden) return;
    const existing = m._id && this.root.querySelector(`.msg[data-id="${m._id}"]`);
    if (existing) { existing.classList.remove('queued'); return; }
    this.removeEmpty();
    const el = this.renderMessage(m, new Map());
    if (el) { add(this.root, el); this.scheduleView(); this.scrollToBottom(); }
  }

  appendQueued(m) {
    this.removeEmpty();
    add(this.root, this.renderUser(m, { queued: true }));
    this.scrollToBottom(true);
  }

  removeEmpty() { this.root.querySelector('.empty')?.remove(); }

  // ---------------------------------------------------------------- assistant

  createAssistant(id) {
    if (this.assistants.has(id)) return this.assistants.get(id);
    const el = h('div.msg.msg-assistant', { 'data-id': id });
    const a = { id, el, text: '', reasoning: '', textEl: null, reasoningEl: null, toolsEl: null, startedAt: Date.now(), streaming: false };
    this.assistants.set(id, a);
    return a;
  }

  startAssistant(id) {
    this.removeEmpty();
    const a = this.createAssistant(id);
    a.streaming = true;
    a.startedAt = Date.now();
    add(this.root, a.el);
    this.scheduleView();
    this.scrollToBottom();
  }

  ensureReasoning(a) {
    if (a.reasoningEl) return;
    const body = h('div.reasoning-body.assistant-text'); // thinking is markdown too: lists, code, headings
    const label = h('span.label', 'Thinking…');
    a.reasoningEl = h('details.reasoning.live', h('summary', icon('chevron', 'chev'), icon('brain'), h('span.spin-think', { 'aria-hidden': 'true' }), label), body);
    // Verbose view shows thinking as it streams. A block the user collapses (or opens) stays that way.
    if (this.view === 'verbose') { a.reasoningEl.open = true; a.reasoningEl.dataset.viewOpen = '1'; }
    a.reasoningEl.querySelector('summary').addEventListener('click', () => { a.reasoningEl.dataset.userToggled = '1'; });
    a.reasoningBody = body;
    a.reasoningLabel = label;
    a.el.prepend(a.reasoningEl);
  }

  endThinking(a) {
    a.reasoningEl.classList.remove('live');
    a.reasoningEl.querySelector('.r-time')?.remove(); // the status timer it carried while live
    const secs = Math.max(1, Math.round((Date.now() - a.startedAt) / 1000));
    a.reasoningLabel.textContent = `Thought for ${secs}s`;
    a.thoughtSecs = secs;
  }

  ensureText(a) {
    if (a.textEl) return;
    a.textEl = h('div.assistant-text');
    if (a.toolsEl) a.el.insertBefore(a.textEl, a.toolsEl); else add(a.el, a.textEl);
  }

  delta({ id, text, reasoning, tools }) {
    const a = this.assistants.get(id) || (this.startAssistant(id), this.assistants.get(id));
    if (reasoning) { a.reasoning += reasoning; this.ensureReasoning(a); }
    if (text) { a.text += text; this.ensureText(a); }
    // Thinking ends when the answer or a tool call starts: it shows as "Thought for Ns" from here on.
    if ((text || tools) && a.reasoningEl?.classList.contains('live')) this.endThinking(a);
    if (tools) {
      for (const [i, t] of Object.entries(tools)) {
        // A reused id from an earlier turn gets its own placeholder (the agent renames it when the turn ends).
        const key = t.id && !this.tools.get(t.id)?.final ? t.id : `${id}-${i}`;
        if (!this.tools.has(key) && t.name) {
          const card = this.createToolCard({ id: key, function: { name: t.name, arguments: '' } }, a);
          card.el.classList.add('preparing', 'fade-in'); // appears mid-stream: fade like the text
        }
        const card = this.tools.get(key);
        if (!card || card.final) continue;
        if (t.fields && Object.keys(t.fields).length) {
          card.args = { ...card.args, ...t.fields };
          setSummary(card.sumEl, card.name, card.args);
        }
        card.metaEl.textContent = t.argsLength >= 1000 ? `${(t.argsLength / 1000).toFixed(1)}k chars` : '';
      }
    }
    this.pendingRender.add(a);
    if (!this.raf) this.raf = requestAnimationFrame(() => this.flush());
  }

  flush() {
    this.raf = 0;
    for (const a of this.pendingRender) {
      if (a.reasoningBody) {
        // Follow the thinking as it streams, unless the user scrolled up inside it.
        followTail(a.reasoningBody, () => renderLive(a.reasoningBody, a.reasoning, (a.thinkFade ||= {})));
      }
      if (a.textEl) {
        renderLive(a.textEl, a.text, (a.textFade ||= {}), { caret: true });
      }
    }
    this.pendingRender.clear();
    this.scrollToBottom();
  }

  finishAssistant(id, m, toolMsgs = new Map(), live = true) {
    const a = this.createAssistant(id);
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; this.flush(); }
    const wasLive = live && a.streaming;
    a.streaming = false;
    a.text = m.content || '';
    a.reasoning = m._reasoning || a.reasoning;
    if (a.reasoning) {
      this.ensureReasoning(a);
      // A streamed reply keeps its finished blocks (no flash at the end); only the last is redone.
      if (wasLive && a.thinkFade) renderLive(a.reasoningBody, a.reasoning, a.thinkFade, { live: false });
      else a.reasoningBody.innerHTML = renderMarkdown(a.reasoning);
      this.onRendered?.(a.reasoningBody);
      a.thinkFade = null;
      a.reasoningEl.classList.remove('live');
      const secs = a.thoughtSecs || Math.max(1, Math.round(((m._ts || Date.now()) - a.startedAt) / 1000));
      a.reasoningLabel.textContent = wasLive ? `Thought for ${secs}s` : 'Thoughts';
    }
    if (a.text.trim()) {
      this.ensureText(a);
      if (wasLive && a.textFade) renderLive(a.textEl, a.text, a.textFade, { live: false });
      else a.textEl.innerHTML = renderMarkdown(a.text);
      this.onRendered?.(a.textEl);
      a.textFade = null;
    } else if (a.textEl) { a.textEl.remove(); a.textEl = null; }
    // Replace any "preparing" placeholder cards with real ones
    // Placeholders made while arguments streamed. The final calls may differ (repaired names,
    // renamed ids, calls recovered from text), so drop any placeholder that doesn't map 1:1.
    const finalIds = new Set((m.tool_calls || []).map((tc) => tc.id));
    for (const [k, v] of [...this.tools.entries()]) {
      if (v.final || v.el.parentElement !== a.toolsEl) continue;
      const tc = (m.tool_calls || []).find((t) => t.id === k);
      if (!finalIds.has(k) || (tc && tc.function.name !== v.name)) { v.el.remove(); this.tools.delete(k); }
    }
    for (const tc of m.tool_calls || []) {
      let card = this.tools.get(tc.id);
      if (!card) {
        card = this.createToolCard(tc, a);
        if (wasLive) card.el.classList.add('fade-in');
      } else {
        card.args = safeParse(tc.function.arguments);
        setSummary(card.sumEl, card.name, card.args);
        card.el.classList.remove('preparing');
        card.metaEl.textContent = '';
      }
      card.final = true;
      card.args = safeParse(tc.function.arguments);
      card.raw = tc.function.arguments;
      const res = toolMsgs.get(tc.id);
      if (res) this.toolResult(tc.id, res, wasLive);
      else this.setToolStatus(tc.id, live ? 'pending' : this.unfinished);
    }
    if (a.text.trim() && !a.actionsEl) {
      const act = (name) => (anchor) => this.onMessageAction?.(name, m, { anchor, el: a.el });
      a.actionsEl = h('div.msg-actions.assistant-actions',
        this.actionBtn('copy', 'Copy response', act('copy')),
        this.readOnly ? null : this.actionBtn('fork', 'Fork conversation from here', act('fork')),
        this.readOnly ? null : this.actionBtn('speaker', 'Read aloud', act('speak')),
        this.timeEl(m));
    }
    if (a.actionsEl) add(a.el, a.actionsEl); // keep last, after any tool cards
    this.scheduleView();
    if (!a.el.firstChild) a.el.remove();
  }

  // ---------------------------------------------------------------- tools

  createToolCard(tc, a) {
    if (!a.toolsEl) { a.toolsEl = h('div.tools'); add(a.el, a.toolsEl); }
    const name = tc.function.name;
    const args = safeParse(tc.function.arguments);
    const isMcp = name.startsWith('mcp__');
    const label = TOOL_LABELS[name] || (isMcp ? name.split('__').slice(1).join(' › ') : name);
    const statusEl = h('span.t-status');
    const sumEl = h('span.t-sum');
    setSummary(sumEl, name, args);
    const metaEl = h('span.t-meta');
    const statEl = h('span.t-stat');
    const iconEl = h('span.t-icon', icon(isMcp ? 'plug' : TOOL_ICONS[name] || 'sparkle'), h('span.spinner.t-spin'));
    const elapsedEl = h('span.t-elapsed');
    const head = h('div.tool-head', iconEl, h('span.t-name', label), sumEl, icon('chevron', 't-chev'), statEl, metaEl, elapsedEl, statusEl);
    const body = h('div.tool-body');
    const el = h('div.tool', { 'data-tool': tc.id, 'data-name': name }, head, body);
    if (name === 'task' || name === 'deep_research') { el.classList.add('tool-sub'); }
    const card = { id: tc.id, name, args, el, head, body, statusEl, sumEl, metaEl, statEl, elapsedEl, progress: '', bodyBuilt: false, result: null };
    head.addEventListener('click', () => {
      card.userToggled = true;
      el.classList.toggle('open');
      if (el.classList.contains('open')) this.buildToolBody(card);
    });
    add(a.toolsEl, el);
    this.tools.set(tc.id, card);
    this.setToolStatus(tc.id, 'pending');
    this.scheduleView();
    return card;
  }

  setToolStatus(id, status, extra = {}) {
    const card = this.tools.get(id);
    if (!card) return;
    card.status = status;
    card.el.classList.remove('pending', 'running', 'done', 'error', 'denied', 'cancelled', 'awaiting-approval');
    card.el.classList.add(status);
    card.statusEl.textContent = '';
    this.scheduleView(); // a group opens while one of its tools runs
    if (status === 'running') {
      card.startedAt = extra.startedAt || Date.now();
      this.trackElapsed(card, true);
      return;
    }
    this.trackElapsed(card, false);
    if (status === 'pending' || status === 'awaiting-approval') return;
    if (status === 'done') add(card.statusEl, icon('check'));
    else if (status === 'cancelled') add(card.statusEl, icon('x'));
    else add(card.statusEl, icon('x'));
  }

  /** Live elapsed time on running tool cards (one shared ticker). */
  trackElapsed(card, on) {
    this.runningCards ||= new Set();
    if (on) this.runningCards.add(card);
    else { this.runningCards.delete(card); card.elapsedEl.textContent = ''; }
    const tick = () => {
      const now = Date.now();
      for (const c of this.runningCards) {
        if (!c.el.isConnected) { this.runningCards.delete(c); continue; }
        const ms = now - c.startedAt;
        c.elapsedEl.textContent = ms < 1000 ? '' : ms < 60000 ? `${Math.floor(ms / 1000)}s` : fmtDuration(ms);
      }
      if (!this.runningCards.size) { clearInterval(this.elapsedTimer); this.elapsedTimer = 0; }
    };
    if (this.runningCards.size && !this.elapsedTimer) this.elapsedTimer = setInterval(tick, 250);
    tick();
  }

  toolProgress(id, chunk) {
    const card = this.tools.get(id);
    if (!card) return;
    card.progress += chunk;
    card.live = true;
    if (card.progress.length > MAX_PROGRESS) {
      const before = card.progress.length;
      card.progress = '…' + card.progress.slice(-MAX_PROGRESS);
      card.progressTrim = (card.progressTrim || 0) + before - card.progress.length; // keeps fade offsets aligned
    }
    if (card.name === 'deep_research') {
      // Folded row: the latest steps under it, and counts on the summary line.
      if (!card.stepsEl) { card.stepsEl = h('div.sub-steps'); card.el.insertBefore(card.stepsEl, card.body); }
      const lines = card.progress.trim().split('\n');
      card.stepsEl.textContent = lines.slice(-5).reverse().join('\n');
      card.metaEl.textContent = researchCounts(lines.filter((l) => l.startsWith('search ')).length, lines.filter((l) => l.startsWith('read ')).length - lines.filter((l) => l.startsWith('skip ')).length);
      return;
    }
    if (card.name === 'task') {
      if (!card.stepsEl) { card.stepsEl = h('div.sub-steps'); card.el.insertBefore(card.stepsEl, card.body); }
      const lines = card.progress.trim().split('\n');
      card.stepsEl.textContent = lines.slice(-5).reverse().join('\n');
      card.metaEl.textContent = `${lines.length} steps`;
      return;
    }
    if (!card.progressScheduled) {
      card.progressScheduled = true;
      requestAnimationFrame(() => {
        card.progressScheduled = false;
        if (card.outEl) followTail(card.body, () => { card.outEl.textContent = card.progress; this.fadeOutput(card); });
        this.scrollToBottom();
      });
    }
  }

  toolResult(id, msg, live = true) {
    const card = this.tools.get(id);
    if (!card) return;
    card.result = msg;
    card.live = live; // fade the output in when it arrives during a turn
    const status = msg._status || 'done';
    this.setToolStatus(id, status);
    const meta = msg._meta || {};
    const parts = [];
    if (msg._ms != null && msg._ms > 400) parts.push(fmtDuration(msg._ms));
    if (card.name === 'bash' && meta.exitCode != null && meta.exitCode !== 0) parts.push(`exit ${meta.exitCode}`);
    if (card.name === 'read_file' && meta.lines) parts.push(`${meta.lines} lines`);
    if ((card.name === 'grep' || card.name === 'glob') && meta.count != null) parts.push(`${meta.count} result${meta.count === 1 ? "" : "s"}`);
    if (card.name === 'task' && meta.steps) parts.push(`${meta.steps} steps`);
    if (card.name === 'deep_research' && meta.searches) parts.push(researchCounts(meta.searches, meta.pages || 0));
    if (card.name === 'web_search' && meta.count != null) parts.push(`${meta.count} result${meta.count === 1 ? '' : 's'}`);
    if (meta.background) parts.push(`in background · ${meta.jobId || meta.shellId}`);
    card.metaEl.textContent = parts.join(' · ');
    // Self-healing: show what was repaired or retried.
    card.healEl?.remove();
    const healed = [...(msg._repairs || []), ...(meta.fuzzy || []).map((n) => `edit ${n}`)];
    if (msg._retries) healed.push(`retried ${msg._retries}× after a transient error`);
    if (healed.length) {
      card.healEl = h('span.t-heal', { title: `Auto-fixed:\n• ${healed.join('\n• ')}` }, icon('sparkle'), msg._retries && !msg._repairs && !meta.fuzzy ? 'retried' : 'auto-fixed');
      card.statusEl.before(card.healEl);
    }
    if (meta.diff != null) {
      card.statEl.innerHTML = `<span class="add">+${meta.added}</span> <span class="del">-${meta.removed}</span>`;
    }
    if (card.stepsEl) card.stepsEl.remove();
    card.bodyBuilt = false;
    this.scheduleView();
    // Auto-expand diffs (small) and errors; collapse finished bash.
    if (card.name === 'todo_write' && meta.todos) {
      // Shown in the chat as a checklist, like Claude Code; changes since the last update are highlighted.
      card.prevTodos = this.lastTodoList;
      this.lastTodoList = meta.todos;
      card.el.classList.add('tool-todos', 'open');
      const done = meta.todos.filter((t) => t.status === 'completed').length;
      const counted = meta.todos.filter((t) => t.status !== 'cancelled').length;
      card.sumEl.textContent = `${done}/${counted} done`;
      card.metaEl.textContent = '';
    }
    // Like Claude Code, steps stay folded when they finish: nothing opens or closes on its own.
    if (card.el.classList.contains('open')) this.buildToolBody(card);
    else card.live = false; // collapsed: opening it later shouldn't replay the fade
  }

  // New command output fades in like streamed text: only characters added since the last frame,
  // and in-flight fades resume after the element is rewritten.
  fadeOutput(card) {
    if (!card.outEl || !card.live) return;
    const st = (card.outFade ||= { end: 0 });
    if (card.progressTrim) {
      const d = card.progressTrim; card.progressTrim = 0;
      st.end = Math.max(0, st.end - d);
      st.fades = (st.fades || []).map((f) => ({ ...f, start: Math.max(0, f.start - d), end: Math.max(0, f.end - d) }));
    }
    fadeIn(card.outEl, st, true);
  }

  buildToolBody(card) {
    if (card.bodyBuilt && card.result) return;
    const fadeResult = card.live && card.result && !card.resultFaded; // a result that just arrived, not one opened later
    if (fadeResult) card.resultFaded = true;
    const body = card.body;
    // Command output reads like a terminal: show its end, unless the user scrolled up inside it.
    const followOutput = (card.name === 'bash' || card.name === 'bash_output' || card.name === 'task') && !card.bodyScrolledUp;
    if (!card.bodyScrollWatch) {
      card.bodyScrollWatch = true;
      body.addEventListener('scroll', () => {
        const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight <= 24;
        if (atEnd) card.bodyScrolledUp = false;
        else if (Date.now() - this.lastUserScroll < 500) card.bodyScrolledUp = true; // the user scrolled up inside it
      }, { passive: true });
    }
    body.textContent = '';
    const args = card.args || {};
    const res = card.result;
    if (card.name === 'bash') {
      add(body, commandBlock(args.command || ''));
      if (res) {
        const r = renderCommandOutput(args.command || '', String(res.content), () => { card.bodyBuilt = false; if (card.el.classList.contains('open')) this.buildToolBody(card); });
        card.outEl = r.out;
        add(body, r.out, r.trailer);
      } else {
        card.outEl = h('pre.out', card.progress || '');
        add(body, card.outEl);
      }
      if (card.live && (fadeResult || !res)) this.fadeOutput(card);
    } else if ((card.name === 'edit_file' || card.name === 'write_file') && res?._meta?.diff != null) {
      add(body, renderDiff(res._meta.diff, args.path));
    } else if (res?._meta?.schedule) {
      add(body, renderSchedulePreview(res._meta.schedule)); // the task as saved
    } else if (card.name === 'todo_write' && res?._meta?.todos) {
      add(body, renderTodoList(res._meta.todos, card.prevTodos));
    } else if (card.name === 'deep_research') {
      add(body, h('div.section-label', 'Question'), h('pre.out', args.question || ''));
      if (res || card.progress) add(body, h('div.section-label', res ? 'Result' : 'Steps'), h('pre.out', res ? String(res.content) : card.progress));
    } else if (card.name === 'task') {
      add(body, h('div.section-label', 'Prompt'), h('pre.out', args.prompt || ''));
      if (res) add(body, h('div.section-label', 'Report'), h('div.assistant-text', { style: { padding: '8px 12px', fontSize: '13px' }, html: renderMarkdown(String(res.content)) }));
      else if (card.progress) add(body, h('div.section-label', 'Steps'), h('pre.out', card.progress));
    } else {
      const showArgs = card.name.startsWith('mcp__') || !['read_file', 'list_dir', 'glob', 'grep', 'todo_write', 'web_fetch', 'bash_output', 'browser_navigate', 'browser_screenshot', 'browser_read_page', 'browser_find', 'browser_get_text', 'browser_tabs'].includes(card.name);
      if (showArgs || !res) add(body, h('div.section-label', 'Input'), codePre(JSON.stringify(args, null, 2), 'json'));
      if (res) {
        if (showArgs) add(body, h('div.section-label', 'Output'));
        const full = String(res.content);
        const text = full.length > 40000 ? full.slice(0, 40000) + '\n…' : full;
        // Show code as code: files as a numbered view, grep matches by file type, JSON as JSON.
        const view = (card.name === 'read_file' && renderCodeView(text, args.path))
          || (card.name === 'grep' && renderGrepOutput(text))
          || (looksJson(full) && codePre(full.length > 40000 ? text : JSON.stringify(JSON.parse(full), null, 2), 'json'))
          || h('pre.out', text);
        add(body, view);
        if (res._image) add(body, h('img', { src: res._image }));
      }
    }
    if (fadeResult && card.name !== 'bash') for (const el of body.children) el.classList.add('fade-in');
    card.bodyBuilt = !!res;
    if (followOutput) body.scrollTop = body.scrollHeight;
  }

  // ---------------------------------------------------------------- permissions

  showPermission(p) {
    if (this.perms.has(p.requestId)) return;
    this.scheduleView();
    const card = this.tools.get(p.toolCallId);
    const wrap = h('div.perm');
    const verb = p.kind === 'edit' ? (p.tool === 'write_file' ? 'create/overwrite this file' : 'make this edit')
      : p.kind === 'exec' ? 'run this command' : p.kind === 'network' ? 'fetch this URL'
      : p.kind === 'browse' ? (p.tool === 'browser_navigate' || p.tool === 'browser_tabs' ? `open ${siteName(p.site)} in the browser` : `use ${siteName(p.site)} in the browser`)
      : p.kind === 'schedule' ? ({ create_scheduled_task: 'create this scheduled task', update_scheduled_task: 'change this scheduled task', delete_scheduled_task: 'delete this scheduled task', run_scheduled_task: 'run this scheduled task now' })[p.tool] || 'change scheduled tasks'
      : p.kind === 'send' ? (p.preview?.github?.question || p.preview?.calendar?.question || 'send this email') : p.tool === 'gmail_create_draft' ? 'save this draft in Gmail' : p.tool === 'gmail_modify' ? `${String(p.args?.action || 'change').replace(/_/g, ' ')} ${p.args?.message_ids?.length || ''} message(s) in Gmail` : `use ${p.tool}`;
    add(wrap, h('div.perm-q', icon('sparkle'), `Allow Operator to ${verb}?`));
    if (!card) {
      // Standalone (e.g. sub-agent tool calls)
      wrap.prepend(h('div.perm-ctx', `${p.tool}: ${p.tool === 'bash' ? p.args.command : p.summary || JSON.stringify(p.args).slice(0, 400)}`));
    }
    if (p.preview?.email) {
      const e = p.preview.email;
      const row = (k, v) => (v ? h('div.em-row', h('span.em-k', k), h('span.em-v', v)) : null);
      const emailEl = h('div.email-preview',
        row('From', e.from), row('To', e.to || '(no recipient)'), row('Cc', e.cc), row('Bcc', e.bcc),
        row('Subject', e.subject || '(no subject)'), row('Replying to', e.inReplyTo),
        h('div.em-body', e.body || '(empty)'));
      if (card) { card.body.textContent = ''; add(card.body, emailEl); card.el.classList.add('open'); card.bodyBuilt = true; }
      else add(wrap, emailEl);
    } else if (p.preview?.calendar) {
      const el = renderCalendarPreview(p.preview.calendar);
      if (card) { card.body.textContent = ''; add(card.body, el); card.el.classList.add('open'); card.bodyBuilt = true; }
      else add(wrap, el);
    } else if (p.preview?.github) {
      const el = renderGitHubPreview(p.preview.github);
      if (card) { card.body.textContent = ''; add(card.body, el); card.el.classList.add('open'); card.bodyBuilt = true; }
      else add(wrap, el);
    } else if (p.preview?.schedule) {
      const el = renderSchedulePreview(p.preview.schedule);
      if (card) { card.body.textContent = ''; add(card.body, el); card.el.classList.add('open'); card.bodyBuilt = true; }
      else add(wrap, el);
    } else if (p.preview?.text != null && card) {
      card.body.textContent = '';
      add(card.body, renderDiff(p.preview.text, p.args.path));
      card.el.classList.add('open');
    } else if (p.preview?.error && card) {
      card.body.textContent = '';
      add(card.body, h('pre.out', `Preview failed: ${p.preview.error}`));
      card.el.classList.add('open');
    } else if (card && p.tool === 'bash') {
      card.body.textContent = '';
      add(card.body, commandBlock(p.args.command), h('div', { style: { height: '8px' } }));
      card.el.classList.add('open');
    }
    const respond = (decision, extra = {}) => {
      this.onPermission(p.requestId, { decision, ...extra });
      this.removePermission(p.requestId);
    };
    const feedback = h('input.input.input-sm', { placeholder: 'Or tell Operator what to do differently…', spellcheck: false });
    const ruleLabel = p.suggestion?.origin ? `Always allow ${siteName(p.suggestion.origin)}` : p.suggestion?.prefix ? `Always allow \`${p.suggestion.prefix}\`` : `Always allow ${p.tool}`;
    const actions = h('div.perm-actions',
      p.kind === 'send'
        ? h('button.btn.btn-primary.btn-sm', { on: { click: () => respond('allow') } }, icon(p.preview?.calendar ? 'calendar' : 'send'), p.preview?.github?.button || p.preview?.calendar?.button || 'Send')
        : h('button.btn.btn-primary.btn-sm', { on: { click: () => respond('allow') } }, 'Allow', h('kbd', '↵')),
      p.kind === 'send' || p.kind === 'schedule' ? null // approved one at a time
        : p.kind === 'edit'
          ? h('button.btn.btn-sm', { on: { click: () => respond('allowMode') } }, 'Allow all edits this session')
          : h('button.btn.btn-sm', { on: { click: () => respond('always', { rule: p.suggestion }) } }, ruleLabel.replace(/`/g, '"')),
      h('button.btn.btn-sm.btn-danger', { on: { click: () => respond('deny', { feedback: feedback.value }) } }, 'Deny', h('kbd', 'esc')),
    );
    feedback.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && feedback.value.trim()) { e.preventDefault(); respond('deny', { feedback: feedback.value }); }
      e.stopPropagation();
    });
    add(wrap, actions, h('div.perm-feedback', feedback));
    let host;
    if (card) { add(card.el, wrap); card.el.classList.add('awaiting-approval'); host = wrap; }
    else { host = h('div.perm-standalone', wrap); add(this.root, host); }
    this.perms.set(p.requestId, { el: host, respond, card, kind: p.kind });
    this.scrollToBottom(true);
  }

  removePermission(requestId) {
    const p = this.perms.get(requestId);
    if (!p) return;
    p.el.remove();
    if (p.card) {
      p.card.el.classList.remove('awaiting-approval');
      // The preview was for deciding; once answered the step folds like any other.
      if (!p.card.userToggled && this.view !== 'verbose') { p.card.el.classList.remove('open'); p.card.bodyBuilt = false; }
    }
    this.perms.delete(requestId);
  }

  /** Respond to the oldest pending permission via keyboard. */
  firstPermission() { return this.perms.values().next().value; }

  showEmpty({ needsSetup, cwd, chat, onSuggestion, onSetup }) {
    this.clear();
    this.onStarter = onSuggestion;
    const sugg = chat ? [
      { title: 'Think something through', desc: 'Talk over a decision or a problem', prompt: 'Help me think something through. Ask me what it is, then ask the questions that would sharpen it.' },
      { title: 'Draft some writing', desc: 'An email, a post, a document', prompt: 'Help me draft something. Ask me what it is, who it is for and the tone I want.' },
      { title: 'Explain a topic', desc: 'From the basics, at my level', prompt: 'Explain a topic to me. Ask me which one and how much I already know.' },
      { title: 'Look something up', desc: 'Search the web and cite the sources', prompt: '/research ' },
    ] : [
      { title: 'Explain this codebase', desc: 'Architecture, key modules and how to run it', prompt: 'Give me a high-level overview of this codebase: architecture, key modules, and how to build and run it.' },
      { title: 'Find and fix a bug', desc: 'Look for likely bugs and fix the most serious one', prompt: 'Look through this codebase for likely bugs. Fix the most serious one and explain what was wrong.' },
      { title: 'Write AGENTS.md', desc: 'Generate agent instructions for this repo', prompt: '/init' },
      { title: 'Review my changes', desc: 'Check uncommitted changes for bugs', prompt: 'Review my uncommitted git changes for bugs, risky edits and missing tests, and suggest improvements.' },
    ];
    add(this.root, h('div.empty',
      h('img.logo', { src: 'logo.svg', alt: '', draggable: 'false' }),
      h('h1', chat ? 'What’s on your mind?' : 'What should we build?'),
      h('p', chat ? 'A chat outside your projects: no files or commands.' : cwd ? `Working in ${cwd}` : 'Choose a workspace folder to get started.'),
      needsSetup ? h('div.setup-card', h('div', h('b', 'Connect a model. '), 'Add an OpenAI-compatible endpoint and API key to start.'), h('button.btn.btn-primary.btn-sm', { on: { click: onSetup } }, 'Open settings')) : null,
      h('div.suggestions', this.starterEls(sugg)),
    ));
  }

  starterEls(list) {
    return list.map((x) => h('div.suggestion', { title: x.prompt, on: { click: () => this.onStarter?.(x.prompt) } }, h('b', x.title), x.desc));
  }

  /** Replace the default starters with ones based on the workspace (if still showing). */
  setStarters(list) {
    const box = this.root.querySelector('.empty .suggestions');
    if (box && list?.length) fill(box, ...this.starterEls(list));
  }
}
