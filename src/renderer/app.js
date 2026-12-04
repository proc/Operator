import { h, $, icon, icons, fmtTokens, fmtDuration, fmtBytes, timeGroup, basename, debounce, fuzzy, textOf, fill, add } from './util.js';
import { Transcript, renderDiff } from './transcript.js';
import { renderMarkdown } from './markdown.js';
import { openSettings, applyTheme } from './settings.js';
import { applyTypography } from './typography.js';
import { openScheduled } from './scheduled.js';
import { openSearch, noteOpened } from './search.js';
import { linkifyFiles, showFile } from './filelinks.js';
import { openModelPicker, makerOf, monogram } from './modelpicker.js';
import { openMenu, closeMenu, menuIsOpen } from './menu.js';
import { createBrowserPane } from './browser-pane.js';
import { createVisualizerBg } from './visualizer-bg.js';
import { openContextPanel, closeContextPanel, contextBar } from './context.js';
import { SUB_OPEN_KEY, subagentsOpen, visibleSubagents, subagentsKey, subStatusText, parseSubOpen } from './subagents.js';
import { AREA_KEY, areaOf, parseAreas, withOpened, startArea, sessionToOpen, areaActivity } from './areas.js';
import { createLiveWhisper } from './live-whisper.js';
import { loadModel, startRecognizer, formatDictation, modelLoaded, startPcmCapture, encodeWav, peak, applySpokenPunctuation } from './dictation.js';

const api = window.api;

const MODES = [
  { id: 'default', label: 'Ask', long: 'Ask before edits', hint: 'Asks before file edits and commands' },
  { id: 'acceptEdits', label: 'Auto-edit', long: 'Edit automatically', hint: 'File edits auto-approved; asks before commands' },
  { id: 'plan', label: 'Plan', long: 'Plan mode', hint: 'Read-only: research and propose a plan' },
  { id: 'bypass', label: 'Bypass', long: 'Bypass permissions', hint: 'Everything runs without asking — use with care' },
];

const EFFORTS = [
  { id: 'default', label: 'Default', short: 'Default', desc: "Don't send a thinking setting; use the model's default" },
  { id: 'off', label: 'Off', short: 'No thinking', desc: 'Disable thinking for faster, cheaper replies' },
  { id: 'minimal', label: 'Minimal', short: 'Minimal', desc: 'Barely any reasoning' },
  { id: 'low', label: 'Low', short: 'Low', desc: 'Quick reasoning for simple tasks' },
  { id: 'medium', label: 'Medium', short: 'Medium', desc: 'Balanced speed and depth' },
  { id: 'high', label: 'High', short: 'High', desc: 'Deepest reasoning for hard problems' },
];

const SLASH = [
  { name: '/init', desc: 'Generate an AGENTS.md for this workspace' },
  { name: '/compact', desc: 'Summarize the conversation to free up context (optional focus)' },
  { name: '/research', desc: 'Research a question on the web and write a cited report: /research <question>' },
  { name: '/schedule', desc: 'Run a prompt on a schedule (opens the editor; text after it becomes the prompt)' },
  { name: '/clear', desc: 'Clear this conversation' },
  { name: '/new', desc: 'Start a new session' },
  { name: '/model', desc: 'Switch model: /model <name>' },
  { name: '/mode', desc: 'Permission mode: default | acceptEdits | plan | bypass' },
  { name: '/cost', desc: 'Show token usage for this session' },
  { name: '/export', desc: 'Export this conversation as Markdown' },
  { name: '/rename', desc: 'Rename this session: /rename <name>' },
  { name: '/tasks', desc: 'Show background tasks: status, model, brief and transcript' },
  { name: '/stop', desc: 'Stop background tasks and sub-agents: /stop [task id | all]' },
  { name: '/settings', desc: 'Open settings' },
  { name: '/help', desc: 'Show keyboard shortcuts and commands' },
];

const CODE_ONLY_SLASH = ['/init', '/mode']; // not offered in a chat

let vizBg = null; // the visualizer background (see visualizer-bg.js); created in init()
const state = {
  config: null,
  info: null,
  sessions: [],
  current: null, // full session
  running: new Map(), // sessionId -> { status, startedAt }
  waiting: new Set(), // sessionIds waiting for permission
  bgJobs: new Map(), // sessionId -> number of background tasks still running
  attachments: [],
  connectors: [], // [{id, name, description, connected, email}]
  history: [],
  historyIdx: -1,
  popup: null,
  modelsByProvider: {},
  mcp: [],
  areas: { area: 'code', last: {} }, // Chat or Code, and the session last open in each (see areas.js)
  subOpen: {}, // sessionId -> true/false: the user showed or hid its sub-agents (see subagents.js)
  subAll: new Set(), // sessions whose every sub-agent is listed ("Show N more")
  subView: null, // the sub-agent open in the main pane: { sessionId, subId, detail }
};

// ------------------------------------------------------------------ elements
const el = {
  app: $('#app'), sessionList: $('#session-list'), input: $('#input'), ghost: $('#input-ghost'),
  send: $('#send-btn'), title: $('#session-title'), workspace: $('#workspace-chip'), provider: $('#provider-select'),
  modelBtn: $('#model-btn'), effortBtn: $('#effort-btn'), modeBtn: $('#mode-btn'), inspector: $('#inspector'),
  status: $('#status-line'), queue: $('#queue-line'), ctx: $('#ctx-meter'), popup: $('#popup'), attachments: $('#attachments'),
  composer: $('#composer'), scroller: $('#transcript-wrap'), suggestHint: $('#suggest-hint'), viewBtn: $('#view-btn'), connectorChips: $('#connector-chips'),
};
const DEFAULT_PLACEHOLDER = el.input.placeholder;

/** Fill the composer with text (from a next-step chip or a suggestion) without sending it. */
function fillComposer(text) {
  el.input.value = text;
  el.input.focus();
  el.input.setSelectionRange(text.length, text.length);
  autosize(); updateSend(); renderSuggestion();
}

/** The suggested next prompt shows as the composer's placeholder; Tab accepts it. */
function currentSuggestion() {
  const s = state.current;
  if (!s || state.subView || state.running.has(s.id) || state.config.promptSuggestions === false) return '';
  if (s.suggestion) return s.suggestion;
  // A new session suggests the most useful starter for its folder.
  if (!s.messages.some((m) => !m._hidden)) return s.starterSuggestion || '';
  return '';
}

function useStarterSuggestion(s, list) {
  s.starterSuggestion = list?.[0]?.suggest || list?.[0]?.title || '';
  if (state.current === s) renderSuggestion();
}

/** Ask for a suggestion for an idle session that has none (once per session per launch). */
const suggestAsked = new Set();
function ensureSuggestion(s) {
  if (!s || s.suggestion || state.running.has(s.id) || !s.messages.some((m) => m.role === 'assistant') || suggestAsked.has(s.id) || state.config.promptSuggestions === false) return;
  suggestAsked.add(s.id);
  api.session.suggest(s.id).then((text) => { if (text && !s.suggestion) { s.suggestion = text; if (state.current === s) renderSuggestion(); } }).catch(() => {});
}
/** The rest of the suggestion when what's typed is the start of it (case-insensitive), else ''. */
function suggestionRest() {
  const sug = currentSuggestion();
  const v = el.input.value;
  if (!sug || !v || state.popup || v.length >= sug.length || sug.slice(0, v.length).toLowerCase() !== v.toLowerCase()) return '';
  return sug.slice(v.length);
}
/** Accept the suggestion (or the rest of it, keeping what was typed). Returns false if there is none to accept. */
function acceptSuggestion() {
  const sug = currentSuggestion();
  if (!sug) return false;
  if (!el.input.value) { fillComposer(sug); return true; }
  const rest = suggestionRest();
  if (!rest) return false;
  fillComposer(el.input.value + rest);
  return true;
}
function renderGhost() {
  const rest = suggestionRest();
  el.ghost.replaceChildren();
  if (!rest) return;
  // Typed text stays invisible here so the rest lines up just after the caret.
  el.ghost.append(document.createTextNode(el.input.value), h('span.ghost-rest', rest));
  el.ghost.scrollTop = el.input.scrollTop;
}
function renderSuggestion() {
  const sug = currentSuggestion();
  const sub = state.subView;
  el.input.placeholder = sub ? `Message ${sub.label || 'the sub-agent'}…` : sug || (state.current?.kind === 'chat' ? 'Ask anything, / for commands' : DEFAULT_PLACEHOLDER);
  const show = !!sug && !state.attachments.length && (!el.input.value || !!suggestionRest());
  el.composer.classList.toggle('has-suggestion', show);
  el.suggestHint.classList.toggle('hidden', !show);
  renderGhost();
}

const transcript = new Transcript($('#transcript'), el.scroller, {
  onMessageAction: (action, m, ctx) => onMessageAction(action, m, ctx),
  onRendered: (node) => linkifyFiles(node, state.current?.cwd, api),
  onAction: async (action, arg) => {
    if (action === 'prompt') { fillComposer(arg); return; }
    if (action === 'cancelJob') { stopJobs([arg]); return; }
    const s = state.current;
    if (!s || state.running.has(s.id)) return;
    state.running.set(s.id, { status: action === 'compact' ? 'Compacting conversation…' : 'Retrying…', startedAt: Date.now() });
    renderStatus();
    try { await api.session.retry(s.id, { compact: action === 'compact' }); }
    catch (e) { state.running.delete(s.id); renderStatus(); toast(e.message, true); }
  },
  onPermission: (requestId, answer) => {
    api.permission.respond(requestId, answer).catch(() => {});
    if (state.current) state.waiting.delete(state.current.id);
    renderSessions();
    el.input.focus();
  },
});

function toast(msg, err = false) {
  const t = h('div.toast' + (err ? '.err' : ''), msg);
  add($('#toast-root'), t);
  setTimeout(() => t.remove(), err ? 6000 : 2800);
}

// ------------------------------------------------------------------ message actions
async function onMessageAction(action, m, { anchor, text, images } = {}) {
  const s = state.current;
  if (!s) return;
  const busy = () => { if (state.running.has(s.id)) { toast('Stop the agent first (Esc).', true); return true; } return false; };
  try {
    if (action === 'copy') {
      await navigator.clipboard.writeText(m.role === 'user' ? (m._display != null ? m._display : textOf(m.content)) : textOf(m.content));
      toast('Copied to clipboard');
    } else if (action === 'fork') {
      const fork = await api.session.fork(s.id, m._id);
      await refreshSessions();
      await openSession(fork.id);
      toast('Forked into a new session');
    } else if (action === 'speak') {
      readAloud(m, anchor);
    } else if (action === 'rewind') {
      if (busy()) return;
      const info = await api.session.rewindInfo(s.id, m._id);
      const n = info.files.length;
      const fileDesc = n ? `restore ${n} file${n === 1 ? '' : 's'} changed since` : 'no file changes to restore';
      const items = [];
      if (n) items.push({ label: 'Restore conversation and code', desc: `Remove this message and everything after; ${fileDesc}`, onSelect: () => doRewind(m, { conversation: true, code: true }) });
      items.push({ label: 'Restore conversation', desc: n ? 'Remove this message and everything after; keep current files' : 'Remove this message and everything after', onSelect: () => doRewind(m, { conversation: true, code: false }) });
      if (n) items.push({ label: 'Restore code', desc: `Keep the conversation; ${fileDesc}`, onSelect: () => doRewind(m, { conversation: false, code: true }) });
      openMenu(anchor, { title: 'Rewind', width: 330, items: () => items, footer: n ? 'Only edits made with Operator’s file tools can be restored (not shell commands).' : null });
    } else if (action === 'edit') {
      if (busy()) return;
      const r = await doRewind(m, { conversation: true, code: true }, { quiet: true, keepComposer: true });
      if (!r) return;
      const atts = [...(m._attachments || []).filter((a) => a.kind !== 'image'), ...(images || []).map((p) => ({ kind: 'image', name: 'image', url: p.image_url.url }))];
      state.running.set(s.id, { status: 'Thinking…', startedAt: Date.now() });
      renderStatus();
      await api.session.send(s.id, text, atts.length ? { attachments: atts } : undefined);
    }
  } catch (e) { toast(e.message, true); }
}

// Read a reply aloud with the system voice. Clicking again (or another reply) stops it.
let speaking = null;
function stopReading() {
  if (!speaking) return;
  const btn = speaking.btn;
  speaking = null;
  speechSynthesis.cancel();
  if (btn?.isConnected) { fill(btn, icon('speaker')); btn.title = 'Read aloud'; btn.classList.remove('open'); }
}
function speakableText(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' (code block) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~\n]+)[*_~]{1,3}/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function readAloud(m, btn) {
  const same = speaking && speaking.id === m._id;
  stopReading();
  if (same) return;
  const text = speakableText(textOf(m.content));
  if (!text) return;
  const u = new SpeechSynthesisUtterance(text);
  const me = { id: m._id, btn };
  u.onend = u.onerror = () => { if (speaking === me) stopReading(); };
  speaking = me;
  if (btn) { fill(btn, icon('speakerStop')); btn.title = 'Stop reading'; btn.classList.add('open'); }
  speechSynthesis.speak(u);
}

async function doRewind(m, opts, { quiet = false, keepComposer = false } = {}) {
  const s = state.current;
  try {
    const r = await api.session.rewind(s.id, m._id, opts);
    s.messages = r.messages;
    s.contextTokens = r.contextTokens;
    s.changesSummary = r.changesSummary;
    renderTranscript(); renderInspector(); renderCtx();
    if (opts.conversation && !keepComposer) {
      // Like Claude Code: put the rewound prompt back into the composer.
      el.input.value = m._display != null ? m._display : textOf(m.content);
      state.attachments = [
        ...(m._attachments || []).filter((a) => a.kind !== 'image'),
        ...(Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').map((p) => ({ kind: 'image', name: 'image', url: p.image_url.url })) : []),
      ];
      renderAttachments(); autosize(); updateSend(); el.input.focus();
    }
    if (!quiet) toast([opts.conversation ? 'Conversation rewound' : null, r.restored.length ? `${r.restored.length} file(s) restored` : null, r.skipped.length ? `${r.skipped.length} too large to restore` : null].filter(Boolean).join(' · ') || 'Done');
    refreshSessions();
    return r;
  } catch (e) { toast(e.message, true); return null; }
}

// ------------------------------------------------------------------ init
async function init() {
  state.info = await api.app.info();
  document.body.classList.add(`platform-${state.info.platform}`);
  state.config = await api.config.get();
  refreshConnectors();
  refreshWhisper();
  applyTheme(state.config);
  applyTypography(state.config);
  vizBg = createVisualizerBg({ isWorking: () => state.running.size > 0, getStats: vizStats });
  vizBg.configure(state.config);
  transcript.setDynamic(state.config.dynamicConversations === true);
  document.documentElement.style.setProperty('--fs', (state.config.fontSize || 14) + 'px');
  if (state.config.sidebarWidth) document.documentElement.style.setProperty('--sidebar-w', state.config.sidebarWidth + 'px');
  if (state.config.inspectorWidth) document.documentElement.style.setProperty('--inspector-w', state.config.inspectorWidth + 'px');
  if (state.config.hideInspector) el.app.classList.add('no-inspector');
  if (state.config.browserWidth) document.documentElement.style.setProperty('--browser-w', state.config.browserWidth + 'px');
  browserPane = createBrowserPane({ api, root: $('#browser-pane'), app: el.app, toast, onToggle: (on) => { $('#toggle-browser').classList.toggle('on', on); updateLayout(); } });
  if (state.config.hideSidebar) el.app.classList.add('no-sidebar');
  updateLayout();
  window.addEventListener('resize', updateLayout);
  window.addEventListener('mouseup', () => setTimeout(updateLayout)); // after a panel was dragged wider
  // A panel shown over the conversation closes when anything outside it is used.
  document.addEventListener('mousedown', (e) => {
    const c = el.app.classList;
    if (!c.contains('peek-sidebar') && !c.contains('peek-inspector')) return;
    if (e.target.closest?.('#sidebar, #inspector, #toggle-sidebar, #toggle-inspector, .menu, .modal-backdrop, .ctx-panel')) return;
    c.remove('peek-sidebar', 'peek-inspector');
  });

  const mod = state.info?.platform === 'darwin' ? '⌘' : 'Ctrl+';
  add($('#new-session'), icon('plus'), h('span.nr-label', 'New session'), h('span.nr-kbd', `${mod}N`));
  add($('#new-chat'), icon('plus'), h('span.nr-label', 'New chat'), h('span.nr-kbd', `⇧${mod}N`));
  for (const b of $('#area-tabs').children) add(b, h('span', b.dataset.area === 'chat' ? 'Chat' : 'Code'), h('span.at-dot'));
  add($('#open-search'), icon('search'), h('span.nr-label', 'Search'), h('span.nr-kbd', `${mod}K`));
  add($('#open-scheduled'), icon('clock'), h('span.nr-label', 'Scheduled'));
  add($('#open-settings'), icon('gear'), 'Settings');
  if (api.isWeb) { // signed in from a browser (web access)
    const out = h('button#web-sign-out.btn.btn-ghost.btn-sm', { title: 'Sign out of this browser', on: { click: () => api.web.signOut() } }, icon('globe'), 'Sign out');
    $('#open-settings').after(out);
  }
  $('#toggle-sidebar').innerHTML = icons.sidebar;
  $('#toggle-inspector').innerHTML = icons.inspector;
  $('#toggle-browser').innerHTML = icons.globe;
  $('#attach-btn').innerHTML = icons.plus;
  $('#mic-btn').innerHTML = icons.mic;
  for (const b of [$('#toggle-sidebar'), $('#toggle-inspector'), $('#toggle-browser'), $('#attach-btn'), $('#mic-btn')]) b.classList.add('icon-btn-svg');

  bindUi();
  window.__opDebug = { addAttachments, state, transcript, showLocalNetworkDialog }; // used by automated UI checks
  setInterval(() => transcript.refreshTimes(), 60000);
  api.on('agent:event', onAgentEvent);
  api.on('menu', onMenu);
  // Scheduled runs start sessions on their own: show them, and open one from its notification.
  api.on('scheduled', () => refreshSessions().catch(() => {}));
  api.on('scheduled:started', () => refreshSessions().catch(() => {}));
  api.on('scheduled:open', ({ sessionId }) => openSession(sessionId).catch(() => {}));
  api.on('mcp:status', (s) => { state.mcp = s; });
  api.on('localnet', (ev) => showLocalNetworkDialog(ev));
  api.mcp.status().then((s) => { state.mcp = s; }).catch(() => {});

  try { state.areas = parseAreas(localStorage.getItem(AREA_KEY)); } catch {}
  try { state.subOpen = parseSubOpen(localStorage.getItem(SUB_OPEN_KEY)); } catch {}
  await refreshSessions();
  // Back to the area and the session that were open last; with nothing remembered, a recently used session or a new one.
  const area = startArea(state.sessions, state.areas);
  setArea(area);
  const last = sessionToOpen(state.sessions, state.areas, area, { freshMs: 6 * 3600e3 });
  // No folder picker at launch: a missing folder shows in the header and is asked about on first use.
  if (last) await openSession(last, { ask: false }).catch(() => newIn(area));
  else await newIn(area);
  el.input.focus();
}

// Make SVG icons in plain buttons size correctly
const style = document.createElement('style');
style.textContent = '.icon-btn-svg svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;display:block}';
add(document.head, style);

// ------------------------------------------------------------------ sessions
async function refreshSessions() {
  const [list, projects] = await Promise.all([api.sessions.list(), api.projects.list()]);
  state.sessions = list;
  state.projects = projects;
  // Pick up work already going on (e.g. after the window was reopened).
  for (const x of list) {
    if (x.running && !state.running.has(x.id)) state.running.set(x.id, { status: 'Working…', startedAt: Date.now() });
    if (x.waiting) state.waiting.add(x.id);
    if (x.bgJobs) state.bgJobs.set(x.id, x.bgJobs); else state.bgJobs.delete(x.id);
  }
  renderSessions();
}

// ------------------------------------------------------------------ areas (Chat | Code)
/** Show an area's side of the sidebar (its list and its "New" button). Opening a session calls this too. */
function setArea(area) {
  state.areas = { ...state.areas, area };
  el.app.dataset.area = area;
  for (const b of $('#area-tabs').children) { const on = b.dataset.area === area; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
  try { localStorage.setItem(AREA_KEY, JSON.stringify(state.areas)); } catch {}
}

/** A new session of an area's kind, without asking about a missing folder (some session has to be shown). */
const newIn = (area) => (area === 'chat' ? newChat() : newSession({}, { ask: false }));

/** The Chat or Code tab was chosen: show its list and go back to the session last open there. */
async function switchArea(area) {
  if (state.areas.area === area && areaOf(state.current) === area) return;
  const remembered = state.areas.last[area];
  setArea(area);
  renderSessions();
  if (areaOf(state.current) === area) return;
  const listed = sessionToOpen(state.sessions, state.areas, area);
  // A session started this run but not used yet isn't listed; it is still there to go back to.
  if (remembered && remembered !== listed) { try { await openSession(remembered, { ask: false }); return; } catch {} }
  if (listed) await openSession(listed, { ask: false }).catch(() => newIn(area));
  else await newIn(area);
}

const SHOW_PER_PROJECT = 8;
const isChat = (s) => s?.kind === 'chat';
/** A session's project (Default when it has none); a chat has no project. */
const projectOf = (s) => (isChat(s) ? null : (s?.projectId && state.projects?.find((p) => p.id === s.projectId)) || state.projects?.find((p) => p.isDefault));

function renderSessions() {
  vizBg?.update(); // an agent may have started or stopped: show or hide the 'agent' background
  const list = el.sessionList;
  const scroll = list.scrollTop;
  list.textContent = '';
  let items = state.sessions;
  if (state.current && !items.find((s) => s.id === state.current.id) && state.current.messages.length) {
    items = [{ id: state.current.id, title: state.current.title, kind: state.current.kind, cwd: state.current.cwd, projectId: projectOf(state.current)?.id, updatedAt: state.current.updatedAt }, ...items];
  }
  const frag = document.createDocumentFragment();
  const area = state.areas.area;
  const chats = items.filter(isChat), coding = items.filter((s) => !isChat(s));
  // Searching is in the search window (⌘K); the sidebar lists one area.
  if (area === 'chat') addChats(frag, chats, '');
  else addProjects(frag, coding, '');
  add(list, frag);
  list.scrollTop = scroll;
  // A dot on the other tab while something there is working or waiting for approval.
  const busy = areaActivity(items, sessionActivity);
  for (const b of $('#area-tabs').children) {
    const act = b.dataset.area === area ? null : busy[b.dataset.area];
    b.classList.toggle('is-running', act === 'running');
    b.classList.toggle('is-waiting', act === 'waiting');
    b.querySelector('.at-dot')?.setAttribute('title', act === 'waiting' ? 'Needs your approval' : act ? 'Working…' : '');
  }
}

/** The Chat area's list: pinned chats, then the rest by day, most recent first. Returns how many rows it added. */
function addChats(frag, chats, q) {
  if (q) {
    chats = chats.map((s) => [s, fuzzy(q, s.title || '')]).filter(([, sc]) => sc >= 0).sort((a, b) => b[1] - a[1]).map(([s]) => s);
    if (!chats.length) return 0;
    add(frag, h('div.session-group.projects-head.chats-head', h('span', 'Chat')));
    for (const s of chats) add(frag, sessionItem(s, { kind: true }));
    return chats.length;
  }
  if (!chats.length) {
    add(frag, h('button.project-empty.chats-empty', { on: { click: () => newChat() } }, 'No chats yet — start one'));
    return 0;
  }
  chats = [...chats].sort((a, b) => (!!b.pinned - !!a.pinned) || (b.updatedAt || 0) - (a.updatedAt || 0));
  let group = null;
  for (const s of chats) {
    const g = s.pinned ? 'Pinned' : timeGroup(s.updatedAt || Date.now());
    if (g !== group) { group = g; add(frag, h('div.session-group.chats-head', g)); }
    add(frag, sessionItem(s));
  }
  return chats.length;
}

/** The Code area's list: projects with their sessions. Returns how many projects it showed. */
function addProjects(frag, items, q) {
  const projects = state.projects || [];
  let shown = 0;
  const head = h('div.session-group.projects-head', h('span', q ? 'Code' : 'Projects'),
    q ? null : h('button.btn.btn-icon.ph-add', { title: 'New project…', on: { click: () => addProject() } }, icon('plus')));
  for (const p of projects) {
    let mine = items.filter((s) => (s.projectId || 'default') === p.id || (!projects.some((x) => x.id === s.projectId) && p.isDefault));
    const nameHit = q && fuzzy(q, `${p.name} ${p.cwd}`) >= 0;
    if (q && !nameHit) mine = mine.map((s) => [s, fuzzy(q, s.title || '')]).filter(([, sc]) => sc >= 0).sort((a, b) => b[1] - a[1]).map(([s]) => s);
    if (q && !nameHit && !mine.length) continue;
    if (!shown++) add(frag, head);
    const collapsed = !q && p.collapsed;
    const isCurrent = projectOf(state.current)?.id === p.id;
    const busy = mine.some((s) => sessionActivity(s.id));
    const row = h('div.project-head' + (isCurrent ? '.current' : '') + (collapsed ? '.collapsed' : '') + (p.missing ? '.missing' : ''), {
      title: p.missing ? `${p.cwd}\nThis folder no longer exists` : p.cwd, 'data-project-id': p.id,
      on: {
        click: () => toggleProject(p),
        contextmenu: (e) => { e.preventDefault(); projectMenu(row, p, mine.length); },
      },
    },
      h('span.ph-chevron', icon('chevron')),
      h('span.ph-name', p.name),
      collapsed && busy ? h('span.s-state.running', { title: 'A session here is working' }) : null,
      h('div.ph-actions',
        h('button.btn.btn-icon', { title: 'Project options', on: { click: (e) => { e.stopPropagation(); projectMenu(e.currentTarget, p, mine.length); } } }, icon('more')),
        h('button.btn.btn-icon', { title: `New session in ${p.name}`, on: { click: (e) => { e.stopPropagation(); newSession({ projectId: p.id }); } } }, icon('compose'))));
    add(frag, row);
    if (collapsed) continue;
    const limit = q || state.expandedProjects?.has(p.id) ? Infinity : SHOW_PER_PROJECT;
    const visible = mine.filter((s, i) => i < limit || s.id === state.current?.id);
    for (const s of visible) { add(frag, sessionItem(s, { kind: !!q })); if (!q) addSubagentRows(frag, s); }
    if (visible.length < mine.length) {
      add(frag, h('button.project-more', { on: { click: () => { (state.expandedProjects ||= new Set()).add(p.id); renderSessions(); } } }, `Show ${mine.length - visible.length} more`));
    }
    if (!mine.length) add(frag, h('button.project-empty', { on: { click: () => newSession({ projectId: p.id }) } }, 'No sessions — start one'));
  }
  if (!q && !shown) add(frag, head); // no projects yet: the heading still offers "New project…"
  return shown;
}

/** What a session is doing, for its sidebar row: 'waiting' | 'running' | 'background' | null. */
function sessionActivity(id) {
  if (state.waiting.has(id)) return 'waiting';
  if (state.running.has(id)) return 'running';
  if (state.bgJobs.get(id)) return 'background';
  return null;
}
function activityLabel(id) {
  const a = sessionActivity(id);
  if (a === 'waiting') return 'Needs your approval';
  if (a === 'running') return state.running.get(id)?.status || 'Working…';
  if (a === 'background') { const n = state.bgJobs.get(id); return `${n} background task${n === 1 ? '' : 's'} running`; }
  return '';
}
/** Keep a running row's tooltip in step with the agent's status without rebuilding the list. */
function updateSessionStatus(id) {
  const row = el.sessionList.querySelector(`.session-item[data-session-id="${CSS.escape(id)}"]`);
  const st = row?.querySelector('.s-state');
  if (st) st.title = activityLabel(id);
}

/** A sidebar row. `kind` (search results, which mix both areas) labels it Chat or Code in place of its age. */
function sessionItem(s, { kind = false } = {}) {
  const act = sessionActivity(s.id);
  const run = !!act;
  const wait = act === 'waiting';
  const item = h('div.session-item' + (state.current?.id === s.id ? '.active' : '') + (act ? '.is-' + act : ''), {
    'data-session-id': s.id,
    title: act ? `${s.title || 'Untitled'} — ${activityLabel(s.id)}` : kind ? `${s.title || 'Untitled'} — ${isChat(s) ? 'Chat' : `Code · ${projectOf(s)?.name || basename(s.cwd)}`}` : s.title,
    on: {
      click: () => openSession(s.id),
      dblclick: (e) => { e.preventDefault(); renameSession(s.id); },
      contextmenu: (e) => { e.preventDefault(); sessionMenu(item, s); },
    },
  },
    act ? h('span.s-state.' + act, { title: activityLabel(s.id), 'aria-label': activityLabel(s.id), role: 'img' }) : null,
    h('div.s-main', h('div.s-title', s.title || 'Untitled')),
    wait ? h('span.s-badge', 'Approve') : null,
    s.pinned && !run && !wait ? h('span.pinned-icon', { title: 'Pinned' }, icon('pin')) : null,
    s.scheduledTaskId && !s.pinned && !run && !wait ? h('span.pinned-icon', { title: 'Started by a scheduled task' }, icon('clock')) : null,
    subToggle(s, kind),
    kind && !run && !wait ? h('span.s-time.s-kind', isChat(s) ? 'Chat' : 'Code') : s.updatedAt && !run && !wait ? h('span.s-time', shortTime(s.updatedAt)) : null,
    h('div.s-actions',
      h('button.btn.btn-icon', { title: 'More', on: { click: (e) => { e.stopPropagation(); sessionMenu(e.currentTarget, s); } } }, icon('more')),
      h('button.btn.btn-icon', { title: 'Delete', on: { click: async (e) => { e.stopPropagation(); await deleteSession(s.id); } } }, icon('trash'))),
  );
  return item;
}

/** Rename a session in place in the sidebar (or in the header if it isn't listed yet). */
function renameSession(id) {
  const item = el.sessionList.querySelector(`.session-item[data-session-id="${CSS.escape(id)}"]`);
  const titleEl = item?.querySelector('.s-title');
  if (!titleEl) {
    if (state.current?.id === id) { el.title.dispatchEvent(new MouseEvent('dblclick')); }
    return;
  }
  const old = (state.sessions.find((x) => x.id === id) || state.current)?.title || '';
  const input = h('input.s-rename', { value: old, spellcheck: false, 'aria-label': 'Session name' });
  titleEl.replaceWith(input);
  item.classList.add('renaming');
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const t = input.value.trim();
    if (save && t && t !== old) await setSessionTitle(id, t);
    else renderSessions();
  };
  for (const ev of ['click', 'dblclick', 'mousedown']) input.addEventListener(ev, (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
  input.addEventListener('blur', () => finish(true));
}

async function setSessionTitle(id, title) {
  await api.session.update(id, { title });
  const listed = state.sessions.find((x) => x.id === id);
  if (listed) listed.title = title;
  if (state.current?.id === id) { state.current.title = title; renderHeader(); }
  renderSessions();
  refreshSessions();
}

/** A session's menu. From the search window: `open` adds Open, `rename` renames there, `onClose` follows the menu. */
function sessionMenu(anchor, s, { open, rename, onClose } = {}) {
  const cur = projectOf(s);
  openMenu(anchor, {
    alignLeft: true, width: 240, onClose,
    items: () => [
      ...(open ? [{ label: isChat(s) ? 'Open chat' : 'Open session', meta: '↵', onSelect: open }] : []),
      { label: 'Rename…', onSelect: () => (rename ? rename() : renameSession(s.id)) },
      { label: s.pinned ? 'Unpin' : isChat(s) ? 'Pin to top' : 'Pin to top of project', onSelect: async () => { await api.session.update(s.id, { pinned: !s.pinned }); refreshSessions(); } },
      ...(isChat(s) ? [] : state.projects.map((p) => ({ section: 'Move to project', label: p.name, desc: shortPath(p.cwd), checked: p.id === cur?.id, onSelect: () => p.id !== cur?.id && moveSession(s.id, p.id) }))),
      ...(() => { const n = subsOf(s.id).filter((r) => r.status !== 'running').length; return n ? [{ section: ' ', label: 'Clear finished sub-agents', desc: `${n} sub-agent${n === 1 ? '' : 's'} and ${n === 1 ? 'its transcript' : 'their transcripts'}`, onSelect: () => clearSubagents(s.id) }] : []; })(),
      { section: ' ', label: isChat(s) ? 'Delete chat' : 'Delete session', onSelect: () => deleteSession(s.id) },
    ],
  });
}

function projectMenu(anchor, p, count, { open, rename, close, onClose } = {}) {
  openMenu(anchor, {
    alignLeft: true, width: 240, onClose,
    items: () => [
      ...(open ? [{ label: 'Open project', meta: '↵', onSelect: open }] : []),
      { label: 'New session', onSelect: () => { close?.(); newSession({ projectId: p.id }); } },
      { label: 'Rename…', onSelect: () => (rename ? rename() : renameProject(p)) },
      { label: 'Change workspace folder…', desc: shortPath(p.cwd), onSelect: () => changeProjectFolder(p) },
      { label: 'Show in Finder', onSelect: () => api.shell.openPath(p.cwd) },
      ...(p.isDefault ? [] : [{ label: 'Remove project…', desc: count ? `Its ${count} session${count === 1 ? '' : 's'} move to ${defaultProject().name}` : 'The folder is not deleted', onSelect: () => removeProject(p, count) }]),
    ],
  });
}

const defaultProject = () => state.projects.find((p) => p.isDefault);
/** A folder path short enough for a menu line: ~ for home, and only the last folders when long. */
function shortPath(p) {
  const home = state.info?.home;
  let out = home && (p === home || p.startsWith(home + '/')) ? '~' + p.slice(home.length) : p;
  const parts = out.split('/');
  if (out.length > 34 && parts.length > 3) out = '…/' + parts.slice(-2).join('/');
  return out;
}

async function toggleProject(p) {
  p.collapsed = !p.collapsed;
  renderSessions();
  await api.projects.update(p.id, { collapsed: p.collapsed }).catch(() => {});
}

async function addProject() {
  const p = await api.projects.create({});
  if (!p) return;
  if (p.existed) toast(`“${p.name}” already uses that folder`);
  await refreshSessions();
  if (p.collapsed) await toggleProject(state.projects.find((x) => x.id === p.id));
  await newSession({ projectId: p.id });
}

function renameProject(p) {
  const head = el.sessionList.querySelector(`.project-head[data-project-id="${CSS.escape(p.id)}"]`);
  const name = head?.querySelector('.ph-name');
  if (!name) return;
  const input = h('input.ph-rename', { value: p.name, spellcheck: false });
  name.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const v = input.value.trim();
    if (save && v && v !== p.name) { await api.projects.update(p.id, { name: v }); }
    await refreshSessions();
    if (state.current) renderHeader();
  };
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
}

async function changeProjectFolder(p) {
  const dir = await api.projects.pickFolder(p.id, p);
  if (!dir || dir === p.cwd) return false;
  const other = state.projects.find((x) => x.cwd === dir && x.id !== p.id);
  if (other && !confirm(`“${other.name}” already uses ${dir}. Use it for “${p.name}” too?`)) return false;
  await api.projects.update(p.id, { cwd: dir });
  await afterProjectChange();
  return true;
}

const missingFolderText = (p) => `The folder for “${p.name}” no longer exists: ${p.cwd}`;

/**
 * Before working in a project: if its folder is gone, say so and ask for a different one.
 * Resolves true when the folder is there (or was just replaced); false leaves everything as it was.
 */
async function ensureWorkspace(p) {
  if (!p) return true;
  const fresh = (await api.projects.list().catch(() => null))?.find((x) => x.id === p.id);
  if (!fresh) return true;
  if (!fresh.missing) {
    if (p.missing) await afterProjectChange(); // it came back (a drive was reconnected): drop the warning
    return true;
  }
  if (!p.missing) { state.projects = state.projects.map((x) => (x.id === fresh.id ? fresh : x)); renderSessions(); if (state.current) { renderHeader(); renderInspector(); } }
  if (state.askingFolder) return false; // one picker at a time
  state.askingFolder = true;
  try {
    if (await changeProjectFolder(fresh)) { toast(`“${fresh.name}” now uses ${shortPath(projectOf({ projectId: fresh.id })?.cwd || '')}`); return true; }
  } catch (e) { toast(e.message, true); return false; } finally { state.askingFolder = false; }
  toast(`${missingFolderText(fresh)}. Choose a different folder to keep working in this project.`, true);
  return false;
}

async function removeProject(p, count) {
  const msg = `Remove the project “${p.name}”?\n\n${count ? `Its ${count} session${count === 1 ? '' : 's'} will move to ${defaultProject().name} and work in ${defaultProject().cwd}. ` : ''}The folder ${p.cwd} is not deleted.`;
  if (!confirm(msg)) return;
  await api.projects.remove(p.id);
  await afterProjectChange();
}

async function moveSession(id, projectId) {
  if (state.running.has(id)) { toast('Stop the session before moving it to another project.', true); return; }
  const r = await api.session.move(id, projectId);
  if (state.current?.id === id) {
    state.current.cwd = r.cwd;
    state.current.projectId = r.projectId === 'default' ? undefined : r.projectId;
  }
  await afterProjectChange();
}

/** A project's folder or a session's project changed: refresh the list and the open session's folder. */
async function afterProjectChange() {
  await refreshSessions();
  if (!state.current) return;
  const p = projectOf(state.current);
  if (p && state.current.cwd !== p.cwd) {
    state.current.cwd = p.cwd;
  }
  renderHeader(); renderTranscript(); renderInspector();
  if (!state.current.messages.length && state.current.cwd && !isChat(state.current)) { const cur = state.current; api.workspace.starters(cur.cwd).then((l) => { transcript.setStarters(l); useStarterSuggestion(cur, l); }).catch(() => {}); }
}

/** Compact age for the session list: now, 5m, 3h, Mon, Nov 3. */
function shortTime(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  const d = new Date(ts);
  if (s < 6 * 86400) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

async function deleteSession(id) {
  const s = state.sessions.find((x) => x.id === id);
  if (!confirm(`Delete “${s?.title || (isChat(s) ? 'this chat' : 'this session')}”? This cannot be undone.`)) return;
  const area = areaOf(s || (state.current?.id === id ? state.current : null));
  await api.session.delete(id);
  state.running.delete(id);
  if (state.subOpen[id] != null) setSubOpen(id, undefined);
  if (state.current?.id === id) {
    state.current = null;
    await refreshSessions();
    // Stay in the area the deleted one was in.
    const next = sessionToOpen(state.sessions, { last: {} }, area);
    if (next) await openSession(next, { ask: false }); else await newIn(area);
  } else refreshSessions();
}

/**
 * New session in a project: `{ projectId }`, `{ cwd }` (that folder's project, created if needed), or the current one.
 * A project whose folder is gone asks for another folder first; `ask: false` (startup, or when some session
 * has to be shown) skips that, and the question comes when the session is used.
 */
async function newSession(where = {}, { ask = true } = {}) {
  if (typeof where === 'string') where = { cwd: where };
  if (!where.cwd && !where.projectId) where = { projectId: projectOf(state.current)?.id || state.config.lastProjectId };
  if (ask && !where.cwd && !(await ensureWorkspace(projectOf({ projectId: where.projectId })))) return;
  const s = await api.session.create(where);
  if (where.cwd || !state.projects?.some((p) => p.id === (s.projectId || 'default'))) await refreshSessions();
  await showSession({ ...s, running: false, changesSummary: [], pendingPermissions: [] });
  el.input.focus();
}

/** New chat: a conversation outside any project, without the coding tools. */
async function newChat() {
  const s = await api.session.create({ kind: 'chat' });
  await showSession({ ...s, running: false, changesSummary: [], pendingPermissions: [] });
  el.input.focus();
}

async function openSession(id, { ask = true } = {}) {
  stopReading();
  if (state.subView) closeSubView({ render: state.current?.id === id });
  if (state.current?.id === id) return;
  const s = await api.session.load(id);
  await showSession(s);
  // Its folder is gone: the session still opens (to read it), and Operator asks for another folder.
  if (ask && !isChat(s)) await ensureWorkspace(projectOf(s));
}

async function showSession(s) {
  if (state.subView) closeSubView({ render: false });
  if (state.current && el.input.value.trim()) (state.drafts ||= {})[state.current.id] = el.input.value;
  state.current = s;
  noteOpened(s.id); // for Recents in the search window
  // Its area comes with it: opened from search, a scheduled run or a notification, the sidebar follows.
  state.areas = withOpened(state.areas, s);
  setArea(state.areas.area);
  el.app.classList.toggle('is-chat', isChat(s));
  el.app.classList.remove('peek-sidebar'); // picked from the sidebar shown over the conversation: get out of the way
  transcript.view = viewOf(s).id;
  el.input.value = state.drafts?.[s.id] || '';
  autosize();
  if (s.running) state.running.set(s.id, state.running.get(s.id) || { status: 'Working…', startedAt: Date.now() });
  else state.running.delete(s.id);
  renderHeader();
  renderTranscript();
  renderInspector();
  renderStatus();
  renderQueue(s.queued || 0);
  renderSessions();
  renderCtx();
  updateSend();
  renderSuggestion();
  ensureSuggestion(s);
  renderConnectorChips();
  transcript.setJobs(s.jobs || []);
  refreshContextWindow();
}

function renderTranscript() {
  const s = state.current;
  const visible = s.messages.filter((m) => !m._hidden);
  if (!visible.length && !s.running) {
    const p = currentProvider();
    transcript.showEmpty({
      cwd: s.cwd,
      chat: isChat(s),
      needsSetup: !p || (!p.hasKey && p.auth !== 'anthropic-signin' && !/localhost|127\.0\.0\.1/.test(p.baseURL || '')) || !(s.model || p.defaultModel),
      onSetup: () => showSettings(),
      onSuggestion: (text) => { el.input.value = text; submit(); },
    });
    if (isChat(s)) { s.starterSuggestion = ''; renderSuggestion(); }
    else if (s.cwd) api.workspace.starters(s.cwd).then((list) => { if (state.current === s) { transcript.setStarters(list); useStarterSuggestion(s, list); } }).catch(() => {});
  } else transcript.renderAll(s.messages, { pendingPermissions: s.pendingPermissions || [] });
  if (s.pendingPermissions?.length) state.waiting.add(s.id);
}

// ------------------------------------------------------------------ header
function currentProvider() {
  const c = state.config;
  return c.providers.find((p) => p.id === state.current?.providerId) || c.providers.find((p) => p.id === c.activeProviderId) || c.providers[0];
}

function renderHeader() {
  const s = state.current;
  renderViewBtn();
  el.title.textContent = s.title || (isChat(s) ? 'New chat' : 'New session');
  el.workspace.textContent = '';
  el.workspace.classList.toggle('hidden', isChat(s));
  const proj = projectOf(s);
  add(el.workspace, icon('folder'), proj?.name || basename(s.cwd) || 'Choose folder');
  el.workspace.classList.toggle('missing', !!proj?.missing);
  el.workspace.title = `${proj ? `Project: ${proj.name}\n` : ''}${s.cwd}${proj?.missing ? '\nThis folder no longer exists' : ''}`;
  renderControls();
}

const shortModel = (m) => String(m || 'Select model').split('/').pop();
/** The model name for the bar under the message box: no file extension or quantization suffix
 *  (Qwen3.8-27B-UD-Q4_K_S.gguf → Qwen3.8-27B). The full name stays in the button's tooltip. */
const barModel = (m) => shortModel(m)
  .replace(/\.gguf$/i, '')
  .replace(/[-_.:](?:UD[-_])?(?:I?Q\d[\w]*|F16|BF16|FP16|FP8|INT[48]|MLX|GGUF|AWQ|GPTQ|\d+bit)(?:[-_.]\w+)*$/i, '') || shortModel(m);
const effortOf = (s) => EFFORTS.find((e) => e.id === (s?.reasoningEffort || state.config.reasoningEffort || 'default')) || EFFORTS[0];

function renderControls() {
  const s = state.current;
  if (!s) return;
  const p = currentProvider();
  const model = s.model || p?.defaultModel;
  el.modelBtn.textContent = '';
  const mk = makerOf(model);
  add(el.modelBtn, monogram(mk, 'mb-mono'), h('span.ctl-label', barModel(model)), h('span.chev', '▾'));
  el.modelBtn.title = `${p?.name || ''} · ${model || 'no model'}`;
  const e = effortOf(s);
  el.effortBtn.textContent = '';
  add(el.effortBtn, icon('brain'), h('span.ctl-label', e.short), h('span.chev', '▾'));
  el.effortBtn.classList.toggle('ctl-off', e.id === 'off');
  const m = MODES.find((x) => x.id === s.mode) || MODES[0];
  el.modeBtn.textContent = '';
  el.modeBtn.className = `ctl-btn mode-${m.id}${isChat(s) ? ' hidden' : ''}`; // a chat has no files or commands to approve
  add(el.modeBtn, h('span.mode-dot'), h('span.ctl-label', m.label), h('span.chev', '▾'));
  el.modeBtn.title = `${m.long}: ${m.hint} (⇧Tab to cycle)`;
}

/** Reload every provider's model list and the current model's context window. */
function reloadModels() {
  state.modelsByProvider = {};
  refreshContextWindow({ fresh: true });
  toast('Reloading models…');
}

function openModelMenu() {
  const s = state.current;
  const cur = currentProvider();
  openModelPicker(el.modelBtn, {
    providers: state.config.providers,
    providerId: cur?.id,
    model: s.model || cur?.defaultModel,
    // A provider's list, or why it couldn't be loaded (the error shows in the picker with Retry).
    load: async (p) => {
      if (state.modelsByProvider[p.id]) return { list: state.modelsByProvider[p.id] };
      try {
        const list = await api.models.list(p.id);
        state.modelsByProvider[p.id] = list;
        if (p.id === currentProvider()?.id) refreshContextWindow({ fresh: true });
        return { list };
      } catch (e) {
        return { list: p.models || [], error: String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
      }
    },
    onSelect: (pid, m) => selectModel(pid, m),
    onReload: () => { state.modelsByProvider = {}; refreshContextWindow({ fresh: true }); },
    onSettings: () => showSettings('providers'),
  });
}

async function selectModel(providerId, model) {
  const s = state.current;
  s.providerId = providerId;
  s.model = model;
  await api.session.update(s.id, { providerId, model });
  renderControls();
  refreshContextWindow({ fresh: true });
  el.input.focus();
}

function openEffortMenu() {
  const cur = effortOf(state.current);
  openMenu(el.effortBtn, {
    title: 'Thinking', width: 300,
    footer: 'Sent as reasoning_effort, or the provider’s equivalent (Settings → Advanced)',
    items: () => EFFORTS.map((e) => ({ label: e.label, desc: e.desc, checked: e.id === cur.id, onSelect: () => setEffort(e.id) })),
  });
}

export const VIEWS = [
  { id: 'verbose', label: 'Verbose', desc: 'Every tool call, its output and the model’s thinking, expanded' },
  { id: 'normal', label: 'Normal', desc: 'Replies with one-line tool calls you can expand' },
  { id: 'summary', label: 'Summary', desc: 'Only final replies; the steps behind each fold away' },
];
const viewOf = (s) => VIEWS.find((v) => v.id === (s?.view || state.config.transcriptView || 'normal')) || VIEWS[1];

function renderViewBtn() {
  const v = viewOf(state.current);
  el.viewBtn.textContent = '';
  add(el.viewBtn, icon('eye'), h('span', v.label));
  el.viewBtn.title = `Transcript view: ${v.label}. Click to change (default for new sessions is in Settings → Appearance).`;
}

function openViewMenu() {
  const cur = viewOf(state.current).id;
  openMenu(el.viewBtn, {
    title: 'Transcript view',
    width: 300,
    items: () => VIEWS.map((v) => ({ label: v.label, desc: v.desc, checked: v.id === cur, onSelect: () => setView(v.id) })),
    footer: 'Sets this session. The default for new sessions is in Settings → Appearance.',
  });
}

async function setView(id) {
  const s = state.current;
  if (!s) return;
  s.view = id;
  transcript.setView(id);
  renderViewBtn();
  await api.session.update(s.id, { view: id }).catch(() => {});
}

async function setEffort(id) {
  state.current.reasoningEffort = id;
  await api.session.update(state.current.id, { reasoningEffort: id });
  renderControls();
  el.input.focus();
}

function openModeMenu() {
  const cur = state.current.mode;
  openMenu(el.modeBtn, {
    title: 'Approvals', width: 320, footer: '⇧Tab cycles modes',
    items: () => MODES.map((m) => ({ label: m.long, desc: m.hint, checked: m.id === cur, onSelect: () => { setMode(m.id); el.input.focus(); } })),
  });
}

async function setMode(mode) {
  if (!state.current) return;
  if (isChat(state.current)) { toast('Approval modes apply to coding sessions. A chat has no files or commands.', true); return; }
  state.current.mode = mode;
  await api.session.update(state.current.id, { mode });
  renderHeader();
}

// ------------------------------------------------------------------ inspector
/** A side-panel section: a heading with optional meta text and actions on the right. */
function inspSection(title, { meta, actions, cls = '' } = {}, ...body) {
  return h('section.insp-section' + cls,
    h('div.insp-head', h('h3', title), meta != null && meta !== '' ? h('span.insp-meta', meta) : null, actions ? h('div.insp-actions', actions) : null),
    ...body);
}

/** Carry on with a task list that was left unfinished (an interrupted run, an error, a restart). */
async function resumeTasks() {
  const s = state.current;
  if (!s || state.running.has(s.id)) return;
  state.running.set(s.id, { status: 'Thinking…', startedAt: Date.now() });
  renderStatus(); renderInspector();
  try { await api.session.resumeTasks(s.id); }
  catch (e) { state.running.delete(s.id); renderStatus(); renderInspector(); toast(e.message, true); }
}

function renderInspector() {
  const s = state.current;
  const box = el.inspector;
  box.textContent = '';
  if (!s) return;
  // Tasks
  // A list with nothing left to do is finished: it stays in the conversation, not here.
  const open = (s.todos || []).filter((t) => t.status === 'pending' || t.status === 'in_progress').length;
  const todos = open ? s.todos : [];
  const resumable = open && !state.running.has(s.id);
  const done = todos.filter((t) => t.status === 'completed').length;
  const counted = todos.filter((t) => t.status !== 'cancelled').length;
  const chat = isChat(s); // no project: nothing to track, change or open
  if (!chat) add(box, inspSection('Tasks', {
    meta: todos.length ? `${done} of ${counted}` : '',
    actions: resumable ? h('button.btn.btn-sm.btn-ghost', { title: `Carry on with the ${open} unfinished task${open === 1 ? '' : 's'}`, on: { click: () => resumeTasks() } }, 'Resume') : null,
  },
    todos.length ? h('div.insp-progress', { title: `${done} of ${counted} done${counted < todos.length ? `, ${todos.length - counted} cancelled` : ''}` }, h('i', { style: { width: `${counted ? (done / counted) * 100 : 0}%` } })) : null,
    todos.length ? h('div.insp-todos', todos.map((t) => h(`div.todo.${['completed', 'in_progress', 'cancelled'].includes(t.status) ? t.status : 'pending'}`, { title: t.status === 'cancelled' ? 'Cancelled' : '' }, h('span.box', t.status === 'completed' ? icon('check') : t.status === 'cancelled' ? icon('x') : null), h('span', t.content))))
      : h('div.insp-empty', 'The agent will track its plan here.')));
  // Changed files
  const changes = s.changesSummary || [];
  const rel = (p) => (p.startsWith(s.cwd + '/') ? p.slice(s.cwd.length + 1) : p);
  const added = changes.reduce((n, c) => n + (c.added || 0), 0);
  const removed = changes.reduce((n, c) => n + (c.removed || 0), 0);
  if (!chat) add(box, inspSection('Changes', {
    meta: changes.length ? h('span.stat', `${changes.length} file${changes.length === 1 ? '' : 's'} `, h('span.add', `+${added}`), ' ', h('span.del', `-${removed}`)) : '',
    actions: changes.some((c) => c.revertible) ? h('button.btn.btn-icon.insp-btn', { title: 'Revert all: restore every file to its state before this session changed it', 'aria-label': 'Revert all', on: { click: () => revert() } }, icon('undo')) : null,
  },
  changes.length ? h('div.insp-files', changes.map((c) => {
    const r = rel(c.path);
    const name = basename(r);
    const dir = r.slice(0, r.length - name.length).replace(/\/$/, '');
    return h('div.change',
      icon('file', 'change-icon'),
      h('span.path', { title: `${c.path}\nClick to open`, on: { click: () => api.shell.openPath(c.path) } }, h('span.change-name', name), dir ? h('span.change-dir', dir) : null),
      c.created ? h('span.change-new', 'new') : null,
      h('button.stat', { title: 'Show the diff', on: { click: () => showFileDiff(c.path) } }, h('span.add', `+${c.added}`), ' ', h('span.del', `-${c.removed}`)),
      c.revertible ? h('button.btn.btn-icon', { title: 'Revert this file', on: { click: () => revert([c.path]) } }, icon('undo')) : null);
  })) : h('div.insp-empty', 'No files changed yet.')));
  const bg = jobsSection(s);
  if (bg) add(box, bg);
  // Context
  const win = s.contextWindow || state.config.contextWindow || 128000;
  const used = s.contextTokens || 0;
  const pct = Math.min(100, (used / win) * 100);
  add(box, inspSection('Context', {
    meta: `${pct < 1 && used ? '<1' : pct.toFixed(0)}%`,
    actions: [
      h('button.btn.btn-icon.insp-btn.ctx-refresh', { title: 'Check the model’s context window again', 'aria-label': 'Check context window again', on: { click: async (e) => { const b = e.currentTarget; b.classList.add('spinning'); await refreshContextWindow({ fresh: true, forget: true }); b.classList.remove('spinning'); } } }, icon('rewind')),
      h('button.btn.btn-sm.btn-ghost', { on: { click: (e) => showContext(e.currentTarget) } }, 'Details'),
      h('button.btn.btn-sm.btn-ghost', { on: { click: () => runCommand('/compact') }, disabled: !s.messages.length }, 'Compact')],
  },
  h('div.ctx-figure', h('b', fmtTokens(used)), ' of ', h('button.ctx-win', { title: 'Set this model’s context window by hand', on: { click: (e) => editContextWindow(e.currentTarget, s, win) } }, fmtTokens(win)), ' tokens'),
  ctxBar(s, win, pct),
  h('div.insp-note', `${CTX_SOURCES[s.contextSource] || 'Detecting window size…'} · ${state.config.autoCompact !== false ? `auto-compacts at ${Math.round((state.config.compactThreshold || 0.85) * 100)}%` : 'auto-compact off'}`)));
  // Usage
  const u = s.usage || {};
  const tile = (label, value) => h('div.stat-tile', h('span.st-value', value), h('span.st-label', label));
  add(box, inspSection('Usage', {},
    h('div.stat-tiles', tile('Input', fmtTokens(u.input)), tile('Cached', fmtTokens(u.cached)), tile('Output', fmtTokens(u.output)), tile('Requests', String(u.requests || 0)))));
  // Rules
  const rules = s.rules || [];
  if (rules.length) {
    add(box, inspSection('Allowed this session', { meta: String(rules.length) },
      rules.map((r) => h('div.rule', h('span', r.origin ? `browser: ${r.origin.replace(/^https?:\/\/(www\.)?/, '')}` : r.prefix ? `${r.tool}: ${r.prefix} *` : r.tool)))));
  }
  // Workspace
  if (chat) add(box, inspSection('Chat', {},
    h('div.insp-empty', 'Outside your projects: no files or commands.'),
    h('div.ws-actions', h('button.btn.btn-sm', { on: { click: () => runCommand('/export') }, disabled: !s.messages.length }, icon('file'), 'Export'))));
  else add(box, inspSection('Workspace', {},
    h('div.ws-row', { title: s.cwd }, icon('folder'), h('div.ws-text', h('span.ws-name', basename(s.cwd)), h('span.ws-path', '\u200e' + (state.info?.home && s.cwd.startsWith(state.info.home + '/') ? '~' + s.cwd.slice(state.info.home.length) : s.cwd)))),
    projectOf(s)?.missing ? h('div.ws-missing', 'This folder no longer exists. Choose a different one to keep working here.') : null,
    h('div.ws-actions',
      projectOf(s)?.missing
        ? h('button.btn.btn-sm', { on: { click: () => ensureWorkspace(projectOf(s)) } }, icon('folder'), 'Choose folder…')
        : h('button.btn.btn-sm', { on: { click: async () => { if (await ensureWorkspace(projectOf(s))) api.shell.openPath(state.current.cwd).catch((e) => toast(e.message, true)); } } }, icon('folder'), 'Open folder'),
      h('button.btn.btn-sm', { on: { click: () => runCommand('/export') }, disabled: !s.messages.length }, icon('file'), 'Export'))));
}

/**
 * macOS Local Network permission: explains why Operator needs it and how to allow it, then keeps
 * checking (every 2 s) and closes once the server is reachable, retrying the message that failed.
 */
function showLocalNetworkDialog({ url, provider, retrySessionId } = {}) {
  if (!url) return;
  const open = document.querySelector('.localnet-dialog');
  if (open) { if (retrySessionId) open.dataset.retry = retrySessionId; return; }
  let host = url;
  try { host = new URL(url).host; } catch {}
  const status = h('div.ln-status', h('span.spinner'), 'Checking access…');
  let timer = 0, closed = false;
  const close = () => { closed = true; clearInterval(timer); document.removeEventListener('keydown', onKey, true); back.remove(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  const card = h('div.modal.localnet-dialog', { 'data-retry': retrySessionId || '' },
    h('div.modal-head', h('h2', 'Allow local network access'), h('button.btn.btn-icon', { title: 'Close', on: { click: close } }, icon('x'))),
    h('div.modal-content',
      h('p', 'Operator needs to reach ', h('b', provider || 'your model server'), ' at ', h('code', host), ', which is on your local network. macOS blocks that until you allow it.'),
      h('ol.ln-steps',
        h('li', 'If macOS just asked whether Operator can find devices on your local network, click ', h('b', 'Allow'), '.'),
        h('li', 'Otherwise, open ', h('b', 'System Settings → Privacy & Security → Local Network'), ' and turn on ', h('b', 'Operator'), '.')),
      status),
    h('div.modal-foot',
      h('button.btn', { on: { click: close } }, 'Not now'),
      h('button.btn', { on: { click: () => check(true) } }, 'Check again'),
      h('button.btn.btn-primary', { on: { click: () => api.localnet.openSettings() } }, 'Open Local Network Settings')));
  const back = h('div.modal-backdrop', { on: { mousedown: (e) => { if (e.target === back) close(); } } }, card);
  const check = async (manual = false) => {
    if (manual) fill(status, h('span.spinner'), 'Checking access…');
    const r = await api.localnet.probe(url).catch(() => 'unreachable');
    if (closed) return;
    status.className = 'ln-status';
    if (r === 'ok' || r === 'ok-refused' || r === 'not-lan') {
      fill(status, icon('check'), 'Access allowed.');
      status.classList.add('ok');
      clearInterval(timer);
      const retryId = card.dataset.retry;
      setTimeout(() => {
        close();
        toast(`Operator can reach ${host} now`);
        if (retryId && state.current?.id === retryId && !state.running.has(retryId)) transcript.onAction?.('retry');
      }, 700);
    } else if (r === 'blocked') {
      fill(status, h('span.spinner'), 'Still blocked. Waiting for you to allow access…');
    } else {
      fill(status, icon('x'), `Access may be allowed, but ${host} isn’t answering. Check that the server is running and the address is right.`);
      status.classList.add('warn');
    }
  };
  document.addEventListener('keydown', onKey, true);
  add($('#modal-root'), back);
  check();
  timer = setInterval(check, 2000);
}

/** The diff of one changed file: its content before this session touched it vs. now. */
async function showFileDiff(file, { list } = {}) {
  const s = state.current;
  if (!s) return;
  document.querySelector('.file-diff')?.closest('.modal-backdrop')?.remove();
  const files = list || (s.changesSummary || []).map((c) => c.path);
  let idx = Math.max(0, files.indexOf(file));
  const body = h('div.fd-body');
  const title = h('div.fd-title');
  const actions = h('div.fd-actions');
  const close = () => { document.removeEventListener('keydown', onKey, true); back.remove(); };
  const go = (d) => { if (files.length > 1) { idx = (idx + d + files.length) % files.length; load(); } };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); el.input.focus(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'j' || e.key === ']') { e.preventDefault(); e.stopPropagation(); go(1); }
    else if (e.key === 'k' || e.key === '[') { e.preventDefault(); e.stopPropagation(); go(-1); }
  };

  const back = h('div.modal-backdrop', { on: { mousedown: (e) => { if (e.target === back) close(); } } },
    h('div.modal.file-diff',
      h('div.modal-head', title, actions, h('button.btn.btn-icon', { title: 'Close (Esc)', on: { click: close } }, icon('x'))),
      body));
  const load = async () => {
    const path = files[idx];
    fill(body, h('div.insp-empty', { style: { padding: '18px' } }, 'Loading…'));
    const d = await api.session.fileDiff(s.id, path).catch((e) => ({ error: e.message }));
    if (!back.isConnected || files[idx] !== path) return;
    if (!d || d.error) { fill(body, h('div.insp-empty', { style: { padding: '18px' } }, d?.error || 'This file has no recorded changes any more.')); fill(title, h('h2', path)); actions.replaceChildren(); return; }
    const dir = d.rel.includes('/') ? d.rel.slice(0, d.rel.lastIndexOf('/') + 1) : '';
    fill(title, 
      h('h2', { title: d.path }, h('span.fd-dir', dir), d.rel.slice(dir.length)),
      h('span.fd-stat', d.created ? h('span.fd-tag', 'new file') : d.deleted ? h('span.fd-tag.del', 'deleted') : null, h('span.add', `+${d.added}`), h('span.del', `-${d.removed}`)));
    const c = (state.current?.changesSummary || []).find((x) => x.path === path);
    fill(actions, 
      files.length > 1 ? h('span.fd-nav', h('button.btn.btn-icon', { title: 'Previous file (k)', on: { click: () => go(-1) } }, h('span.fd-up', icon('chevron'))), h('span.fd-pos', `${idx + 1} of ${files.length}`), h('button.btn.btn-icon', { title: 'Next file (j)', on: { click: () => go(1) } }, h('span.fd-down', icon('chevron')))) : null,
      !d.deleted ? h('button.btn.btn-sm.btn-ghost', { on: { click: () => api.shell.openPath(path) } }, 'Open') : null,
      c?.revertible ? h('button.btn.btn-sm.btn-ghost', { title: 'Restore this file to how it was before this session', on: { click: async () => { close(); await revert([path]); } } }, icon('undo'), 'Revert') : null);
    fill(body, d.unavailable ? h('div.insp-empty', { style: { padding: '18px' } }, d.unavailable) : renderDiff(d.diff, d.rel, { limit: 20000 }));
    body.scrollTop = 0;
  };
  document.addEventListener('keydown', onKey, true);
  add($('#modal-root'), back);
  load();
}

async function revert(paths) {
  const n = paths ? paths.length : (state.current.changesSummary || []).filter((c) => c.revertible).length;
  if (!confirm(`Revert ${n} file(s) to their original contents? Files created in this session will be deleted.`)) return;
  try { const r = await api.session.revert(state.current.id, paths); toast(`Reverted ${r.length} file(s)`); } catch (e) { toast(e.message, true); }
}

// Side panel context bar: the same per-category breakdown as Details, fetched again
// (debounced) whenever the session's size, window or messages change.
const ctxBreakdowns = new Map(); // session id -> { key, data }
const ctxKey = (s) => `${s.contextTokens || 0}|${s.contextWindow || 0}|${s.messages.length}|${s.mode}`;
const fetchCtxBreakdown = debounce(async (id) => {
  const s = state.current;
  if (!s || s.id !== id) return;
  const key = ctxKey(s);
  try {
    const data = await api.session.context(id);
    ctxBreakdowns.set(id, { key, data });
    if (state.current?.id === id) swapCtxBar(data);
  } catch {}
}, 400);

// Replace only the bar, so a Details popover anchored in the side panel stays put.
const swapCtxBar = (data) => el.inspector.querySelector('.ctx-bar.insp')?.replaceWith(contextBar(data, 'insp'));

function ctxBar(s, win, pct) {
  const c = ctxBreakdowns.get(s.id);
  if (!c || c.key !== ctxKey(s)) fetchCtxBreakdown(s.id);
  if (c?.data) return contextBar(c.data, 'insp');
  // Until the breakdown arrives: the total as one segment.
  return h('div.ctx-bar.insp', h('i', { style: { width: pct + '%', background: 'var(--blue)' } }));
}

function showContext(anchor) {
  const s = state.current;
  if (!s) return;
  const load = async () => {
    const data = await api.session.context(s.id);
    ctxBreakdowns.set(s.id, { key: ctxKey(s), data });
    if (state.current?.id === s.id) swapCtxBar(data);
    return data;
  };
  openContextPanel(anchor, load, {
    canCompact: s.messages.length > 0 && !state.running.has(s.id),
    onCompact: () => runCommand('/compact'),
  });
}

function renderCtx() {
  const s = state.current;
  const win = s?.contextWindow || state.config.contextWindow || 128000;
  const used = s?.contextTokens || 0;
  const frac = Math.min(1, used / win);
  const C = 2 * Math.PI * 6;
  el.ctx.className = 'ctx-meter' + (frac > 0.85 ? ' crit' : frac > 0.65 ? ' warn' : '');
  el.ctx.innerHTML = `<svg viewBox="0 0 16 16"><circle class="track" cx="8" cy="8" r="6"/><circle class="bar" cx="8" cy="8" r="6" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - frac)}"/></svg><span>${used ? Math.round(frac * 100) + '%' : ''}</span>`;
  el.ctx.title = `Context: ${fmtTokens(used)} / ${fmtTokens(win)} tokens. Click for a breakdown.`;
}

// ------------------------------------------------------------------ status
let statusTimer;
// The status line says what the agent is doing. Tool calls arrive already described ("Reading
// agent.js…"). While it waits on the model or the model is reasoning, there is no tool to name,
// so say what the work is about: the heading the model just wrote in its reasoning, else the task
// in progress, else that we are waiting on the model.
function reasoningTopic() {
  let a;
  for (const x of transcript.assistants.values()) a = x;
  if (!a?.reasoning || !a.reasoningEl?.classList.contains('live')) return '';
  const heads = [...a.reasoning.matchAll(/^[ \t]*(?:\*\*([^*\n]+)\*\*|#{1,4}[ \t]+([^\n]+?))[ \t]*$/gm)];
  const hd = heads.at(-1);
  return hd ? (hd[1] || hd[2]).replace(/[:.…\s]+$/, '').trim() : '';
}
const clipStatus = (t) => (t.length > 80 ? t.slice(0, 79).trimEnd() + '…' : t);

function statusLabel(label) {
  if (label !== 'Thinking…' && label !== 'Reasoning…') return label;
  const s = state.current;
  const task = (s?.todos || []).find((t) => t.status === 'in_progress')?.content;
  const topic = label === 'Reasoning…' ? reasoningTopic() : '';
  if (topic) return clipStatus(topic) + '…';
  if (task) return clipStatus(String(task).replace(/[.…\s]+$/, '')) + '…';
  if (label === 'Reasoning…') return 'Working out the next step…';
  const model = shortModel(s?.model || currentProvider()?.defaultModel);
  return s?.model || currentProvider()?.defaultModel ? `Waiting for ${model}…` : 'Waiting for the model…';
}

// ------------------------------------------------------------------ sub-agents (sidebar rows and read-only view)
// Sub-agents a session started (the task tool) are listed as indented rows under it; one opens
// read-only in the main pane, drawn by a second Transcript, with a way back to its session.
const subsOf = (id) => (state.current?.id === id ? state.current.subagents : state.sessions.find((x) => x.id === id)?.subagents) || [];
const subTitle = (r) => `${r.label || 'Sub-agent'} — ${r.status === 'running' ? r.last || 'Working…' : subStatusText(r)}${r.steps ? ` · ${r.steps} step${r.steps === 1 ? '' : 's'}` : ''}${r.background ? ' · in background' : ''}`;
const viewedSub = (id) => (state.subView?.sessionId === id ? state.subView.subId : null);

/** New sub-agent summaries for a session. Returns true when the sidebar needs redrawing. */
function setSubagents(id, list) {
  const before = subagentsKey(subsOf(id));
  const listed = state.sessions.find((x) => x.id === id);
  if (listed) listed.subagents = list;
  if (state.current?.id === id) state.current.subagents = list;
  if (subagentsKey(list) !== before) return true;
  // Only progress changed: keep the tooltips current without rebuilding the list.
  for (const r of list) { const row = el.sessionList.querySelector(`.sub-item[data-sub-id="${CSS.escape(r.id)}"]`); if (row) row.title = subTitle(r); }
  return false;
}

const isSubOpen = (s) => subagentsOpen(subsOf(s.id), { choice: state.subOpen[s.id], parentRunning: state.running.has(s.id), activeId: viewedSub(s.id) });
function setSubOpen(id, open) {
  const known = new Set(state.sessions.map((x) => x.id));
  state.subOpen = Object.fromEntries(Object.entries({ ...state.subOpen, [id]: open }).filter(([k]) => known.has(k) || k === id));
  try { localStorage.setItem(SUB_OPEN_KEY, JSON.stringify(state.subOpen)); } catch {}
  renderSessions();
}

/** The count and chevron at the end of a session row that has sub-agents. */
function subToggle(s, kind) {
  const list = subsOf(s.id);
  if (kind || !list.length) return null;
  const open = isSubOpen(s);
  const n = list.length;
  return h('button.s-subs' + (open ? '.open' : ''), {
    title: `${open ? 'Hide' : 'Show'} ${n} sub-agent${n === 1 ? '' : 's'}`, 'aria-expanded': String(open),
    on: { click: (e) => { e.stopPropagation(); setSubOpen(s.id, !open); }, dblclick: (e) => e.stopPropagation() },
  }, h('span.s-subs-n', String(n)), icon('chevron'));
}

function addSubagentRows(frag, s) {
  const list = subsOf(s.id);
  if (!list.length || !isSubOpen(s)) return;
  const activeId = viewedSub(s.id);
  const { rows, hidden } = visibleSubagents(list, { all: state.subAll.has(s.id), activeId });
  if (hidden) add(frag, h('button.project-more.sub-more', { on: { click: () => { state.subAll.add(s.id); renderSessions(); } } }, `Show ${hidden} earlier`));
  for (const r of rows) add(frag, subItem(s, r, r.id === activeId));
}

function subItem(s, r, active) {
  const item = h(`div.session-item.sub-item.sub-${r.status}` + (active ? '.active' : ''), {
    'data-sub-id': r.id, title: subTitle(r),
    on: { click: () => openSubView(s.id, r.id), contextmenu: (e) => { e.preventDefault(); subMenu(item, s, r); } },
  },
    h('span.sub-state', { 'aria-label': subStatusText(r), role: 'img' }, r.status === 'running' ? h('span.spin') : r.status === 'done' ? icon('check') : r.status === 'failed' ? icon('x') : h('span.sub-stopped')),
    h('div.s-main', h('div.s-title', r.label || 'Sub-agent')),
    r.status !== 'running' && r.ended ? h('span.s-time', shortTime(r.ended)) : null,
    h('div.s-actions',
      h('button.btn.btn-icon', { title: 'More', on: { click: (e) => { e.stopPropagation(); subMenu(e.currentTarget, s, r); } } }, icon('more')),
      h('button.btn.btn-icon', { title: 'Delete sub-agent', on: { click: (e) => { e.stopPropagation(); deleteSubagent(s.id, r); } } }, icon('trash'))));
  return item;
}

function subMenu(anchor, s, r) {
  openMenu(anchor, {
    alignLeft: true, width: 220,
    items: () => {
      const cur = subsOf(s.id).find((x) => x.id === r.id) || r;
      const finished = subsOf(s.id).filter((x) => x.status !== 'running').length;
      return [
        ...(viewedSub(s.id) === r.id ? [] : [{ label: 'Open transcript', onSelect: () => openSubView(s.id, r.id) }]),
        { label: 'Rename…', onSelect: () => renameSubagent(s.id, cur) },
        ...(cur.status === 'running' && cur.jobId ? [{ label: 'Stop sub-agent', onSelect: () => stopSubagent(s.id, cur) }] : []),
        { section: ' ', label: 'Delete sub-agent', onSelect: () => deleteSubagent(s.id, cur) },
        ...(finished > (cur.status === 'running' ? 0 : 1) ? [{ label: 'Clear finished sub-agents', desc: `Deletes ${finished} and their transcripts`, onSelect: () => clearSubagents(s.id) }] : []),
      ];
    },
  });
}

/** Runs a sub-agent action in the main process and shows the list it returns. */
async function subagentAction(sessionId, name, ...args) {
  const r = await api.session[name](sessionId, ...args);
  if (r?.subagents && setSubagents(sessionId, r.subagents)) renderSessions();
  return r?.result;
}

async function stopSubagent(sessionId, r) {
  const ok = await subagentAction(sessionId, 'stopSubagent', r.id).catch(() => false);
  toast(ok ? 'Stopped' : 'It had already finished');
  if (state.subView?.subId === r.id) { subLastLoad = 0; refreshSubView(); }
}

async function deleteSubagent(sessionId, r) {
  const running = r.status === 'running';
  if (!confirm(`Delete sub-agent “${r.label || 'Sub-agent'}”?${running ? ' It is still working and will be stopped.' : ''} Its transcript is removed. This cannot be undone.`)) return;
  if (state.subView?.sessionId === sessionId && state.subView.subId === r.id) closeSubView();
  try { await subagentAction(sessionId, 'deleteSubagent', r.id); toast('Sub-agent deleted'); } catch (e) { toast(e.message, true); }
}

async function clearSubagents(sessionId) {
  const finished = subsOf(sessionId).filter((x) => x.status !== 'running');
  if (!finished.length) { toast('No finished sub-agents to clear.'); return; }
  if (!confirm(`Delete ${finished.length} finished sub-agent${finished.length === 1 ? '' : 's'} and ${finished.length === 1 ? 'its transcript' : 'their transcripts'}? This cannot be undone.`)) return;
  if (state.subView?.sessionId === sessionId && finished.some((x) => x.id === state.subView.subId)) closeSubView();
  try { const n = await subagentAction(sessionId, 'clearSubagents'); toast(`Cleared ${n} sub-agent${n === 1 ? '' : 's'}`); } catch (e) { toast(e.message, true); }
}

/** Renames a sub-agent in place: on its row in the left pane, or in the view's bar when that's where it shows. */
function renameSubagent(sessionId, r) {
  const viewing = state.subView?.sessionId === sessionId && state.subView.subId === r.id;
  const titleEl = (viewing && $('#sub-bar .sub-label')) || el.sessionList.querySelector(`.sub-item[data-sub-id="${CSS.escape(r.id)}"] .s-title`);
  if (!titleEl) return;
  const old = r.label || '';
  const input = h('input.s-rename.sub-rename', { value: old, spellcheck: false, 'aria-label': 'Sub-agent name' });
  titleEl.closest('.sub-item')?.classList.add('renaming');
  titleEl.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const t = input.value.trim();
    if (save && t && t !== old) {
      try { await subagentAction(sessionId, 'renameSubagent', r.id, t); } catch (e) { toast(e.message, true); }
    }
    renderSessions();
    if (state.subView?.subId === r.id) { subLastLoad = 0; state.subView.key = ''; await refreshSubView(); }
  };
  for (const ev of ['click', 'dblclick', 'mousedown']) input.addEventListener(ev, (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
  input.addEventListener('blur', () => finish(true));
}

let subTranscript = null, subTimer = 0, subLoading = false, subLastLoad = 0, mainScrollTop = 0, mainDraft = null;

/**
 * Sends the composer's text to the sub-agent in view: a working one takes it at its next step;
 * a finished one picks its conversation back up and answers (the parent session gets a notice).
 */
async function submitToSub() {
  const v = state.subView;
  const text = el.input.value.trim();
  if (!v || !text) return;
  if (state.attachments.length) { toast('Attachments can’t be sent to a sub-agent. Remove them, or go back to the session.', true); return; }
  el.input.value = ''; autosize(); updateSend();
  state.history.unshift(text); state.history = state.history.slice(0, 100); state.historyIdx = -1;
  try {
    const r = await api.session.messageSubagent(v.sessionId, v.subId, text);
    if (r?.queued) toast('Queued: it gets your message at its next step');
  } catch (e) {
    if (state.subView === v && !el.input.value) { el.input.value = text; autosize(); updateSend(); }
    toast(e.message, true);
    return;
  }
  if (state.subView !== v) return;
  subLastLoad = 0;
  if (subTranscript) subTranscript.stickToBottom = true;
  refreshSubView();
}

async function openSubView(sessionId, subId) {
  if (state.current?.id !== sessionId) await openSession(sessionId, { ask: false });
  if (state.current?.id !== sessionId) return;
  const d = await api.session.subagent(sessionId, subId).catch(() => null);
  if (!d) { toast('That sub-agent’s transcript is no longer available.', true); return; }
  if (state.current?.id !== sessionId) return;
  if (!state.subView) {
    mainScrollTop = el.scroller.scrollTop;
    // The composer talks to the sub-agent now: put the session's draft aside until we're back.
    mainDraft = { text: el.input.value, attachments: state.attachments };
    el.input.value = ''; state.attachments = []; renderAttachments(); closePopup();
  }
  state.subView = { sessionId, subId, detail: null, key: '', label: d.label };
  el.app.classList.add('viewing-sub');
  el.app.classList.remove('peek-sidebar');
  $('#sub-view').classList.remove('hidden');
  drawSubView(d, true);
  renderSessions();
  autosize(); updateSend(); renderSuggestion();
  el.input.focus();
  clearInterval(subTimer);
  subTimer = setInterval(() => { if (state.subView?.detail?.status === 'running') refreshSubView(); }, 1500);
}

function closeSubView({ render = true } = {}) {
  if (!state.subView) return;
  state.subView = null;
  clearInterval(subTimer);
  el.app.classList.remove('viewing-sub');
  $('#sub-view').classList.add('hidden');
  subTranscript?.clear();
  // The composer is the session's again, with the draft it had.
  closePopup();
  el.input.value = mainDraft?.text || ''; state.attachments = mainDraft?.attachments || []; mainDraft = null;
  renderAttachments(); autosize(); updateSend(); renderSuggestion();
  if (!render) return;
  if (transcript.stickToBottom) transcript.scrollToBottom(true); else el.scroller.scrollTop = mainScrollTop;
  $('#jump-bottom').classList.toggle('hidden', transcript.stickToBottom);
  renderSessions();
  el.input.focus();
}

async function refreshSubView() {
  const v = state.subView;
  if (!v || subLoading || Date.now() - subLastLoad < 700) return;
  subLoading = true; subLastLoad = Date.now();
  try { const d = await api.session.subagent(v.sessionId, v.subId); if (state.subView === v && d) drawSubView(d); } catch {} finally { subLoading = false; }
}

function drawSubView(d, first = false) {
  const v = state.subView;
  if (!v) return;
  v.detail = d;
  const steps = d.steps ? ` · ${d.steps} step${d.steps === 1 ? '' : 's'}` : '';
  fill($('#sub-bar'),
    h('button.btn.btn-sm.btn-ghost.sub-back', { title: 'Back to the session (Esc)', on: { click: () => closeSubView() } }, icon('chevron', 'sub-back-icon'), h('span.sub-back-title', state.current?.title || 'Session')),
    h('span.sub-sep', '/'),
    h('span.sub-label', { title: `${d.label} — double-click to rename`, on: { dblclick: () => renameSubagent(d.sessionId, d) } }, d.label || 'Sub-agent'),
    h(`span.sub-status.${d.status}`, d.status === 'running' ? h('span.spin') : null, `${subStatusText(d)}${steps}${d.background ? ' · background' : ''}`),
    h('span.spacer'),
    d.status === 'running' && d.jobId ? h('button.btn.btn-sm', { title: 'Stop this sub-agent', on: { click: () => stopSubagent(d.sessionId, d) } }, 'Stop') : null,
    h('button.btn.btn-icon.btn-ghost.sub-more', { title: 'More', on: { click: (e) => subMenu(e.currentTarget, { id: d.sessionId }, d) } }, icon('more')));
  const last = d.messages.at(-1);
  v.label = d.label;
  if (!el.input.value) renderSuggestion();
  const key = `${d.status}|${d.messages.length}|${last ? JSON.stringify(last).length : 0}|${(d.queued || []).length}`;
  if (!first && v.key === key) return;
  v.key = key;
  const scroller = $('#sub-scroll');
  subTranscript ||= new Transcript($('#sub-transcript'), scroller, {
    readOnly: true,
    onRendered: (node) => linkifyFiles(node, state.current?.cwd, api),
    onMessageAction: async (action, m) => {
      if (action !== 'copy') return;
      await navigator.clipboard.writeText(textOf(m.content));
      toast('Copied to clipboard');
    },
  });
  const t = subTranscript;
  const top = scroller.scrollTop, stick = first || t.stickToBottom;
  t.view = 'normal';
  t.unfinished = d.status === 'running' ? 'running' : 'cancelled';
  t.renderAll(d.messages, { keepScroll: !first });
  if (stick) t.stickToBottom = true; else scroller.scrollTop = top;
  const root = $('#sub-transcript');
  if (!d.messages.length) add(root, h('div.msg.msg-notice', 'This sub-agent’s steps were not kept.'));
  if (d.status === 'failed' && d.result) add(root, h('div.msg.msg-notice.error', d.result));
  else if (d.status === 'cancelled') add(root, h('div.msg.msg-notice', d.ended ? 'Stopped before it finished.' : 'Operator was closed while this sub-agent was working.'));
  else if (d.status === 'running') add(root, h('div.msg.msg-notice.sub-working', h('span.spin'), d.last || 'Working…'));
  for (const q of d.queued || []) add(root, h('div.sub-queued', h('span.sub-queued-tag', 'Queued'), h('span.sub-queued-text', q)));
}

// Esc leaves the sub-agent view (before it can reach "stop the agent").
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !state.subView || menuIsOpen() || document.querySelector('.modal-backdrop') || state.popup || document.activeElement?.classList.contains('sub-rename')) return;
  e.preventDefault(); e.stopImmediatePropagation();
  closeSubView();
}, true);

// ------------------------------------------------------------------ background jobs
const runningJobs = (s = state.current) => (s?.jobs || []).filter((j) => j.status === 'running');

async function stopJobs(ids) {
  const s = state.current;
  if (!s || !ids.length) return;
  const results = await Promise.all(ids.map((id) => api.session.cancelJob(s.id, id).catch(() => false)));
  const n = results.filter(Boolean).length;
  if (n) toast(n === 1 ? 'Stopped' : `Stopped ${n} tasks`);
}

/** Stop menu for the background line: the jobs it lists, plus "Stop all". One job stops directly. */
const jobElapsed = (j) => fmtDuration((j.ended || Date.now()) - j.started);
// Background tasks: the side panel's list and the task view (/tasks).
const bgJobs = (s = state.current) => (s?.jobs || []).filter((j) => !j.foreground);
const jobStatusText = (j) => ({ running: 'Running', done: 'Finished', failed: 'Failed', cancelled: 'Stopped' }[j.status] || j.status);
function jobStatusIcon(j) { return j.status === 'running' ? h('span.spin') : h(`span.job-dot.${j.status}`, icon(j.status === 'done' ? 'check' : 'x')); }

/** The task view: every background task of this session, with its status, model, brief and transcript. */
function openTaskView(focusId) {
  const s = state.current;
  if (!s) return;
  document.querySelector('.task-view')?.closest('.modal-backdrop')?.remove();
  const all = () => (state.current?.id === s.id ? state.current.jobs || [] : []).filter((j) => !j.foreground || j.kind === 'agent');
  const latest = (f) => [...all()].reverse().find(f)?.id;
  let selected = focusId || latest((j) => j.kind === 'agent' && j.status === 'running') || latest((j) => j.kind === 'agent' && !j.foreground) || latest(() => true);
  let detail = null, timer = 0, lastKey = '';
  const list = h('div.tv-list');
  const pane = h('div.tv-detail');
  const close = () => { clearInterval(timer); document.removeEventListener('keydown', onKey, true); off(); back.remove(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); el.input.focus(); } };
  const back = h('div.modal-backdrop', { on: { mousedown: (e) => { if (e.target === back) close(); } } },
    h('div.modal.task-view',
      h('div.modal-head', h('h2', 'Background tasks'), h('button.btn.btn-icon', { title: 'Close', on: { click: close } }, icon('x'))),
      h('div.modal-body', list, pane)));

  const drawList = () => {
    const jobs = [...all()].reverse();
    fill(list, ...(jobs.length ? jobs.map((j) => h('button.tv-item' + (j.id === selected ? '.active' : ''), { on: { click: () => { selected = j.id; detail = null; lastKey = ''; drawList(); load(); } } },
      h('div.tv-item-top', jobStatusIcon(j), h('span.tv-item-label', j.label)),
      h('div.tv-item-sub', `${j.foreground ? 'In chat' : j.kind === 'agent' ? 'Sub-agent' : 'Command'} · ${jobElapsed(j)}${j.kind === 'agent' && j.steps ? ` · ${j.steps} steps` : ''}`))) : [h('div.insp-empty', { style: { padding: '12px' } }, 'No background tasks in this session.')]));
  };
  const drawDetail = () => {
    const j = detail || all().find((x) => x.id === selected);
    if (!j) { fill(pane, h('div.insp-empty', { style: { padding: '24px' } }, 'Ask the agent to run something in the background, or use /tasks later.')); return; }
    const scroller = pane.querySelector('.tv-scroll');
    const atBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    const prevTop = scroller?.scrollTop || 0;
    const openTools = new Set([...pane.querySelectorAll('details[open][data-k]')].map((d) => d.dataset.k));
    const meta = [
      ['Status', h(`span.tv-status.${j.status}`, jobStatusIcon(j), jobStatusText(j))],
      ['Model', j.kind === 'agent' ? `${j.model || 'default model'}${j.provider ? ` · ${j.provider}` : ''}` : '—'],
      ['Started', new Date(j.started).toLocaleTimeString()],
      ['Duration', jobElapsed(j)],
      ...(j.kind === 'agent' ? [['Steps', String(j.steps || 0)]] : []),
      ['ID', h('code', j.id)],
    ];
    const tr = (detail?.transcript || []);
    const body = h('div.tv-scroll',
      h('div.tv-head', icon(j.kind === 'agent' ? 'bot' : 'terminal', 'job-kind'), h('h3', j.label), h('span.spacer'),
        j.status === 'running' ? h('button.btn.btn-sm', { on: { click: () => stopJobs([j.id]) } }, 'Stop') : null),
      h('div.tv-meta', meta.map(([k, v]) => h('div.tv-meta-row', h('span.tv-k', k), h('span.tv-v', v)))),
      h('section.tv-sec', h('h4', j.kind === 'agent' ? 'Brief' : 'Command'), j.kind === 'agent' ? h('div.tv-brief.md', { html: renderMarkdown(detail?.detail || j.detail || '') }) : h('pre.tv-pre', detail?.detail || j.detail)),
      j.kind === 'agent' ? h('section.tv-sec', h('h4', 'Transcript'),
        tr.length ? tr.map((m, mi) => m.role === 'user'
          ? h('div.tv-msg.user', h('div.md', { html: renderMarkdown(m.text) }))
          : h('div.tv-msg.assistant',
            m.reasoning ? h('details.tv-think', { 'data-k': `r${mi}`, open: openTools.has(`r${mi}`) }, h('summary', 'Thinking'), h('div.md', { html: renderMarkdown(m.reasoning) })) : null,
            m.text ? h('div.md', { html: renderMarkdown(m.text) }) : null,
            m.tools.map((t, ti) => h(`details.tv-tool.${t.status}`, { 'data-k': `t${mi}.${ti}`, open: openTools.has(`t${mi}.${ti}`) },
              h('summary', h('span.tv-tool-name', t.name), h('span.tv-tool-sum', t.summary), h('span.tv-tool-st', t.status === 'running' ? h('span.spin') : t.status === 'error' ? 'error' : '')),
              h('div.tv-tool-label', 'Input'), h('pre.tv-pre', t.args),
              t.result != null ? [h('div.tv-tool-label', 'Result'), h('pre.tv-pre', t.result)] : null))))
          : h('div.insp-empty', j.status === 'running' ? 'Working on it — steps appear here as it goes.' : 'No steps recorded.'),
        j.status === 'running' ? h('div.tv-working', h('span.spin'), j.last || 'Working…') : null) : null,
      j.status !== 'running' ? h('section.tv-sec', h('h4', j.kind === 'agent' ? 'Report' : 'Output'),
        j.kind === 'agent' && j.status === 'done' ? h('div.tv-report.md', { html: renderMarkdown(detail?.result ?? j.result ?? '') }) : h('pre.tv-pre', detail?.result ?? j.result ?? '(none)')) : (j.kind !== 'agent' && j.progress?.length ? h('section.tv-sec', h('h4', 'Latest output'), h('pre.tv-pre', (detail?.progress || j.progress).join('\n'))) : null));
    fill(pane, body);
    body.scrollTop = atBottom && j.status === 'running' ? body.scrollHeight : prevTop;
  };
  const load = async () => {
    const id = selected;
    if (!id) { drawDetail(); return; }
    const d = await api.session.jobDetail(s.id, id).catch(() => null);
    if (id !== selected) return;
    const key = JSON.stringify(d);
    if (key === lastKey && detail) return;
    lastKey = key;
    detail = d;
    drawDetail();
  };
  const off = onJobsChanged(() => { drawList(); load(); });
  timer = setInterval(() => { drawList(); if (all().find((x) => x.id === selected)?.status === 'running') load(); }, 1500);
  document.addEventListener('keydown', onKey, true);
  add($('#modal-root'), back);
  drawList(); drawDetail(); load();
}

const jobsListeners = new Set();
function onJobsChanged(fn) { jobsListeners.add(fn); return () => jobsListeners.delete(fn); }

function jobsSection(s) {
  const jobs = s.jobs || [];
  if (!jobs.length) return null;
  const running = jobs.filter((j) => j.status === 'running').length;
  return inspSection('Background tasks', { meta: running ? `${running} running` : '', cls: '.bg-section' },
    [...jobs].reverse().map((j) => h(`div.job.${j.status}`,
      h('div.job-head',
        h('span.job-icon', j.status === 'running' ? h('span.spinner') : icon(j.status === 'done' ? 'check' : 'x')),
        icon(j.kind === 'agent' ? 'bot' : 'terminal', 'job-kind'),
        h('span.job-label', { title: j.detail, style: { cursor: 'pointer' }, on: { click: () => openTaskView(j.id) } }, j.label),
        h('span.job-time', jobElapsed(j)),
        j.status === 'running' ? h('button.btn.btn-sm.btn-ghost', { title: 'Stop this background job', on: { click: () => stopJobs([j.id]) } }, 'Stop') : null),
      j.status === 'running' && j.last ? h('div.job-last', j.last) : null,
      j.status !== 'running' ? h('div.job-last', `${j.status === 'done' ? 'Finished' : j.status === 'failed' ? 'Failed' : 'Stopped'}${j.kind === 'agent' && j.steps ? ` · ${j.steps} steps` : ''}`) : null)));
}

function renderStatus() {
  const s = state.current;
  const r = s && state.running.get(s.id);
  // While the agent works, the in-progress task shows a spinner (task list and side panel).
  el.app.classList.toggle('agent-working', !!r);
  vizBg?.update();
  // The Tasks panel offers Resume only while the agent is idle.
  if (renderStatus.working !== !!r) { renderStatus.working = !!r; renderInspector(); }
  clearInterval(statusTimer);
  renderSuggestion();
  if (!r) { el.status.classList.add('hidden'); updateSend(); return; }
  // It's the last line of the conversation: keep it in view when it appears.
  if (el.status.classList.contains('hidden')) { el.status.classList.remove('hidden'); transcript.scrollToBottom(); }
  // Build once and only update text: re-creating the spinner restarts its animation,
  // which made it stutter on every status change and timer tick.
  if (!el.status.querySelector('.spin-think')) {
    el.status.textContent = '';
    add(el.status, h('span.spin-think', { 'aria-hidden': 'true' }), h('span.status-text'), h('span.muted.status-time'));
  }
  const text = el.status.querySelector('.status-text');
  const time = el.status.querySelector('.status-time');
  const setLabel = () => {
    const label = statusLabel(r.status || 'Thinking…');
    if (text.textContent === label) return;
    text.textContent = label;
    text.title = label;
  };
  setLabel();
  const tick = () => {
    const t = fmtDuration(Date.now() - r.startedAt);
    if (time.textContent !== t) time.textContent = t;
    setLabel();
    syncThinkingRow();
  };
  tick();
  statusTimer = setInterval(tick, 1000);
  updateSend();
}

/** Like Claude Code, one line while the model thinks: the live "Thinking" row in the transcript
 *  carries the status words and the timer (and opens to show the thoughts), and the status line
 *  under the chat hides itself (styles.css) until the row turns into "Thought for Ns". */
function syncThinkingRow() {
  const row = transcript.root.querySelector('details.reasoning.live > summary');
  if (!row || el.status.classList.contains('hidden')) return;
  const label = row.querySelector('.label'), text = el.status.querySelector('.status-text')?.textContent;
  if (text && label.textContent !== text) label.textContent = text;
  let t = row.querySelector('.r-time');
  if (!t) { t = h('span.r-time'); label.after(t); }
  const now = el.status.querySelector('.status-time')?.textContent || '';
  if (t.textContent !== now) t.textContent = now;
}

function renderQueue(count) {
  if (!count) { el.queue.classList.add('hidden'); return; }
  el.queue.classList.remove('hidden');
  el.queue.textContent = '';
  add(el.queue, `${count} message${count > 1 ? 's' : ''} queued — will be delivered at the next step`, h('button', { on: { click: async () => { await api.session.clearQueue(state.current.id); renderQueue(0); transcript.root.querySelectorAll('.msg-user.queued').forEach((x) => x.remove()); } } }, 'Cancel'));
}

function updateSend() {
  // In a sub-agent's view the button only sends (its own Stop is in the bar above).
  const running = state.current && state.running.has(state.current.id) && !state.subView;
  const hasText = el.input.value.trim() || state.attachments.length;
  el.send.className = 'send-btn' + (running && !hasText ? ' stop' : '');
  el.send.innerHTML = running && !hasText ? icons.stop : icons.send;
  el.send.title = running && !hasText ? 'Stop (Esc)' : 'Send (Enter)';
  el.send.querySelector('svg').style.cssText = 'width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round';
  el.send.disabled = !running && !hasText;
}

// ------------------------------------------------------------------ agent events
/** What the Operator visualizer scene shows about the open session and the others running. */
function vizStats() {
  const s = state.current;
  return {
    id: s?.id,
    ctx: s?.contextTokens || 0,
    win: s?.contextWindow || state.config.contextWindow || 128000,
    compactAt: state.config.autoCompact !== false ? state.config.compactThreshold || 0.85 : null,
    usage: s?.usage, model: s?.model,
    waiting: s ? state.waiting.has(s.id) : false,
    subagents: (s?.subagents || []).filter((r) => r.status === 'running').map((r) => ({ id: r.id, label: r.label })),
    jobs: (s?.jobs || []).filter((j) => j.status === 'running' && j.kind !== 'agent').length,
    todos: s?.todos || [],
    changes: s?.changesSummary || [],
    sessions: [...state.running.keys()].filter((id) => id !== s?.id)
      .map((id) => ({ id, title: state.sessions.find((x) => x.id === id)?.title || '', waiting: state.waiting.has(id) })),
  };
}

function onAgentEvent(ev) {
  const { sessionId, type } = ev;
  // The model's output plays the visualizer background like typing does; its thinking more quietly.
  if (type === 'assistant:delta') { vizBg?.text(ev.text); vizBg?.text(ev.reasoning, 0.6); }
  else if (type === 'tool:status' && ev.status === 'running') vizBg?.kick();
  vizBg?.agent(ev, state.current?.id);
  vizBg?.update();
  const isCurrent = state.current?.id === sessionId;
  const s = isCurrent ? state.current : null;

  // Global (sidebar) bookkeeping
  if (type === 'state') {
    if (ev.running) {
      const known = state.running.has(sessionId);
      const r = state.running.get(sessionId) || { startedAt: Date.now() }; r.status = ev.status || r.status; state.running.set(sessionId, r);
      if (!known) renderSessions();
      else updateSessionStatus(sessionId);
    }
  }
  if (type === 'message' && !state.running.has(sessionId) && ev.message.role === 'user' && !ev.message._ui) {
    state.running.set(sessionId, { status: 'Thinking…', startedAt: Date.now() });
    renderSessions();
  }
  if (type === 'done') {
    state.running.delete(sessionId);
    state.waiting.delete(sessionId);
    renderSessions();
    if (!document.hasFocus() && Notification?.permission === 'granted') new Notification('Operator', { body: 'Agent finished: ' + (state.sessions.find((x) => x.id === sessionId)?.title || '') });
  }
  if (type === 'permission') { state.waiting.add(sessionId); renderSessions(); }
  if (type === 'permission:cancel') { state.waiting.delete(sessionId); renderSessions(); }
  if (type === 'jobs') {
    const n = (ev.jobs || []).filter((j) => j.status === 'running').length;
    let redraw = false;
    if (n !== (state.bgJobs.get(sessionId) || 0)) { if (n) state.bgJobs.set(sessionId, n); else state.bgJobs.delete(sessionId); redraw = true; }
    if (ev.subagents) redraw = setSubagents(sessionId, ev.subagents) || redraw;
    if (redraw) renderSessions();
    if (state.subView?.sessionId === sessionId) refreshSubView();
  }
  if (type === 'title') { const it = state.sessions.find((x) => x.id === sessionId); if (it) it.title = ev.title; renderSessions(); }
  if (!isCurrent) return;

  switch (type) {
    case 'state':
      renderStatus();
      break;
    case 'message':
      s.messages.push(ev.message);
      transcript.appendMessage(ev.message);
      if (!state.sessions.find((x) => x.id === s.id)) refreshSessions();
      renderStatus();
      break;
    case 'queued':
      if (ev.message) { transcript.appendQueued(ev.message); }
      renderQueue(ev.count);
      break;
    case 'assistant:start':
      transcript.startAssistant(ev.id);
      break;
    case 'assistant:delta':
      transcript.delta(ev);
      if (ev.reasoning) syncThinkingRow(); // the row may have just appeared: give it the status at once
      break;
    case 'assistant:end':
      s.messages.push(ev.message);
      transcript.finishAssistant(ev.id, ev.message);
      break;
    case 'tool:status':
      transcript.setToolStatus(ev.toolCallId, ev.status, ev);
      break;
    case 'tool:progress':
      transcript.toolProgress(ev.toolCallId, ev.chunk);
      break;
    case 'tool:result':
      s.messages.push(ev.message);
      transcript.toolResult(ev.toolCallId, ev.message);
      break;
    case 'permission':
      transcript.showPermission(ev);
      notifyAttention('Operator needs your approval', `${ev.tool}: ${ev.summary || ''}`);
      break;
    case 'permission:cancel':
      transcript.removePermission(ev.requestId);
      break;
    case 'todos':
      s.todos = ev.todos; renderInspector();
      break;
    case 'jobs':
      s.jobs = ev.jobs; renderInspector(); transcript.setJobs(ev.jobs); if (s === state.current) jobsListeners.forEach((fn) => fn());
      break;
    case 'changes':
      s.changesSummary = ev.changes; renderInspector();
      break;
    case 'usage':
      s.usage = ev.usage; s.contextTokens = ev.contextTokens; s.contextWindow = ev.contextWindow;
      renderCtx(); renderInspector();
      break;
    case 'context':
      s.contextWindow = ev.contextWindow; s.contextSource = ev.source;
      renderCtx(); renderInspector();
      break;
    case 'rules':
      s.rules = ev.rules; renderInspector();
      break;
    case 'mode':
      s.mode = ev.mode; renderHeader();
      break;
    case 'title':
      s.title = ev.title; renderHeader();
      break;
    case 'suggestion':
      s.suggestion = ev.text || undefined; renderSuggestion();
      break;
    case 'compacting':
      if (ev.active) { state.running.set(s.id, { status: 'Compacting conversation…', startedAt: Date.now(), compacting: true }); renderStatus(); }
      else if (state.running.get(s.id)?.compacting) { state.running.delete(s.id); renderStatus(); }
      break;
    case 'compacted':
      s.messages = ev.messages; s.contextTokens = ev.contextTokens;
      transcript.renderAll(s.messages);
      renderCtx(); renderInspector();
      break;
    case 'error':
      // macOS blocked the local network: ask for access (the error text carries the hint).
      if (/Privacy & Security → Local Network/.test(ev.message || '')) {
        const p = state.config.providers.find((x) => x.id === s.providerId) || currentProvider();
        if (p) showLocalNetworkDialog({ url: p.baseURL, provider: p.name, retrySessionId: s.id });
      }
      break;
    case 'done':
      renderStatus();
      renderQueue(0);
      refreshSessions();
      break;
  }
}

function notifyAttention(title, body) {
  if (document.hasFocus()) return;
  try { if (Notification.permission === 'granted') new Notification(title, { body }); } catch {}
}

// ------------------------------------------------------------------ composer
function autosize() {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(el.input.scrollHeight, window.innerHeight * 0.4) + 'px';
}

async function submit() {
  const s = state.current;
  if (!s) return;
  if (state.subView) return submitToSub();
  const text = el.input.value.trim();
  if (!text && !state.attachments.length) return;
  if (text.startsWith('/') && !state.attachments.length) {
    const handled = await runCommand(text);
    if (handled) { el.input.value = ''; autosize(); updateSend(); return; }
  }
  const p = currentProvider();
  if (!p || !(s.model || p.defaultModel)) { toast('Select a provider and model first.', true); showSettings(); return; }
  // Nothing runs in a folder that is gone: ask for another one first (the message stays in the box if not).
  if (!isChat(s) && !(await ensureWorkspace(projectOf(s)))) return;
  if (state.current !== s || el.input.value.trim() !== text) return; // moved on while the picker was open
  const atts = state.attachments;
  state.history.unshift(text);
  state.history = state.history.slice(0, 100);
  state.historyIdx = -1;
  el.input.value = '';
  state.attachments = [];
  renderAttachments();
  autosize();
  delete state.drafts?.[s.id];
  if (!state.running.has(s.id)) state.running.set(s.id, { status: 'Thinking…', startedAt: Date.now() });
  renderStatus();
  try {
    await api.session.send(s.id, text, atts.length ? { attachments: atts } : undefined);
  } catch (e) {
    state.running.delete(s.id);
    renderStatus();
    toast(e.message, true);
  }
  if (Notification?.permission === 'default') Notification.requestPermission().catch(() => {});
}

async function runCommand(text) {
  const [cmd, ...restArr] = text.trim().split(/\s+/);
  const rest = restArr.join(' ');
  const s = state.current;
  switch (cmd) {
    case '/rename':
      if (rest.trim()) { await setSessionTitle(s.id, rest.trim().slice(0, 200)); toast('Session renamed'); }
      else renameSession(s.id);
      return true;
    case '/tasks': {
      const jobs = s.jobs || [];
      const pick = rest ? jobs.find((j) => j.id === rest || j.label.toLowerCase().includes(rest.toLowerCase())) : null;
      openTaskView(pick?.id);
      return true;
    }
    case '/stop': {
      const jobs = runningJobs();
      if (!jobs.length) { toast('Nothing is running in the background.'); return true; }
      const pick = rest && rest !== 'all' ? jobs.filter((j) => j.id === rest || j.label.toLowerCase().includes(rest.toLowerCase())) : jobs;
      if (!pick.length) { toast(`No running task matches “${rest}”. Running: ${jobs.map((j) => j.id).join(', ')}`, true); return true; }
      await stopJobs(pick.map((j) => j.id));
      return true;
    }
    case '/schedule':
      showScheduled(rest ? { prompt: rest } : null);
      return true;
    case '/research':
      if (!rest) { toast('Add a question: /research <question>', true); return true; }
      if (state.config?.enableResearch === false) { toast('Web search and deep research are turned off in Settings → Model & behavior.', true); return true; }
      if (!state.running.has(s.id)) state.running.set(s.id, { status: 'Thinking…', startedAt: Date.now() });
      renderStatus();
      try { await api.session.send(s.id, `Call the deep_research tool with this question, unchanged, and no other tool:\n\n${rest}`, { display: text.trim() }); }
      catch (e) { state.running.delete(s.id); renderStatus(); toast(e.message, true); }
      return true;
    case '/init':
      if (isChat(s)) { toast('A chat has no workspace. Start a session in a project to use /init.', true); return true; }
      state.running.set(s.id, { status: 'Thinking…', startedAt: Date.now() });
      renderStatus();
      await api.session.init(s.id);
      return true;
    case '/compact':
      if (state.running.has(s.id)) { toast('Wait for the agent to finish first.', true); return true; }
      try { const ok = await api.session.compact(s.id, rest); if (!ok) toast('Nothing to compact yet.'); } catch (e) { toast(e.message, true); }
      return true;
    case '/clear':
      try { await api.session.clear(s.id); s.messages = []; s.todos = []; s.contextTokens = 0; s.changesSummary = []; renderTranscript(); renderInspector(); renderCtx(); } catch (e) { toast(e.message, true); }
      return true;
    case '/new':
      if (isChat(s)) await newChat(); else await newSession();
      return true;
    case '/model':
      if (rest) { await selectModel(currentProvider().id, rest); toast(`Model set to ${rest}`); } else openModelMenu();
      return true;
    case '/mode': {
      const m = MODES.find((x) => x.id.toLowerCase() === rest.toLowerCase() || x.label.toLowerCase() === rest.toLowerCase());
      if (m) setMode(m.id); else toast('Modes: default, acceptEdits, plan, bypass', true);
      return true;
    }
    case '/cost': {
      const u = s.usage || {};
      toast(`Input ${fmtTokens(u.input)} (cached ${fmtTokens(u.cached)}) · Output ${fmtTokens(u.output)} · ${u.requests || 0} requests`);
      return true;
    }
    case '/export':
      try { const p = await api.session.export(s.id); if (p) toast(`Exported to ${p}`); } catch (e) { toast(e.message, true); }
      return true;
    case '/settings':
      showSettings();
      return true;
    case '/help':
      showHelp();
      return true;
  }
  return false;
}

const CTX_SOURCES = {
  endpoint: 'Window reported by endpoint', ollama: 'Window reported by Ollama', lmstudio: 'Window reported by LM Studio',
  known: 'Window from known model specs', learned: 'Window learned from an API error', override: 'Window set manually', fallback: 'Window unknown — using fallback',
};

/** Click the window size to type the right one for this model; empty goes back to detecting it. */
function editContextWindow(btn, s, win) {
  const p = currentProvider();
  const model = s.model || p?.defaultModel;
  if (!p || !model) return;
  const own = p.contextWindows?.[model];
  const input = h('input.input.ctx-win-input', { type: 'text', inputmode: 'numeric', value: own ? String(own) : '', placeholder: String(win), 'aria-label': `Context window for ${model}` });
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    if (save) {
      const raw = input.value.trim().toLowerCase().replace(/[,_\s]/g, '');
      const m = raw.match(/^(\d+(?:\.\d+)?)(k|m)?$/);
      const n = m ? Math.round(Number(m[1]) * (m[2] === 'k' ? 1024 : m[2] === 'm' ? 1048576 : 1)) : null;
      if (raw && (!n || n < 1024)) { toast('Enter a size like 32768, 128k or 1m.', true); done = false; input.focus(); return; }
      await api.models.setContextWindow(p.id, model, n);
      state.config = await api.config.get();
      toast(n ? `Context window for ${model} set to ${n.toLocaleString()} tokens.` : `Detecting the context window for ${model} again.`);
    }
    await refreshContextWindow({ fresh: true });
    renderInspector();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
  input.addEventListener('blur', () => finish(true));
  btn.replaceWith(input);
  input.focus();
  input.select();
}

/** Look up the current model's context window. fresh: ask the provider again instead of using what's cached. */
async function refreshContextWindow({ fresh = false, forget = false } = {}) {
  const s = state.current;
  if (!s) return;
  const key = `${s.id}|${s.providerId}|${s.model}`;
  try {
    // A session that has run keeps its own copy in its agent; refresh that one too.
    const r = fresh && s.messages.length ? await api.session.refreshContextWindow(s.id, { forget }) : await api.models.contextWindow(s.providerId, s.model, { fresh, forget });
    if (state.current !== s || `${s.id}|${s.providerId}|${s.model}` !== key) return;
    s.contextWindow = r.contextWindow;
    s.contextSource = r.source;
    renderCtx();
    renderInspector();
  } catch {}
}


function renderAttachments() {
  el.attachments.textContent = '';
  state.attachments.forEach((a, i) => {
    const remove = h('button.att-x', { title: 'Remove', on: { click: () => { state.attachments.splice(i, 1); renderAttachments(); updateSend(); } } }, '×');
    if (a.kind === 'image') { add(el.attachments, h('div.attachment', { title: a.path || a.name }, h('img', { src: a.url }), remove)); return; }
    add(el.attachments, h('div.att-chip', { title: a.path },
      icon(a.kind === 'folder' ? 'folder' : 'file'),
      h('span.att-name', a.name),
      a.size != null ? h('span.att-size', fmtBytes(a.size)) : null,
      remove));
  });
}

function addAttachments(list) {
  for (const a of list) {
    if (a.kind === 'error') { toast(`${a.name}: ${a.error}`, true); continue; }
    if (a.path && state.attachments.some((x) => x.path === a.path)) continue;
    state.attachments.push(a);
  }
  renderAttachments();
  updateSend();
  el.input.focus();
}

async function addImageFiles(files) {
  const list = [];
  for (const f of files) {
    if (!f.type.startsWith('image/')) continue;
    if (f.size > 8 * 1024 * 1024) { toast(`${f.name} is too large (max 8MB)`, true); continue; }
    const url = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(f); });
    list.push({ kind: 'image', name: f.name || 'pasted image', url, size: f.size });
  }
  addAttachments(list);
}

// ------------------------------------------------------------------ dictation
// Default engine: Whisper (whisper.cpp, native, offline), with live draft text while you talk.
// Fallback when Whisper isn't built: Vosk (offline, WebAssembly). Optional: a provider's
// Whisper-compatible /audio/transcriptions API (Settings → Voice).
const MAX_RECORDING_MS = 5 * 60 * 1000;
const voiceCfg = () => state.config.voice || {};
/** 'whisper' (default when the native engine is built), 'local' (Vosk) or 'api'. */
function voiceEngine() {
  const e = voiceCfg().engine;
  if (e === 'api' || e === 'local') return e;
  return state.whisper?.available === false ? 'local' : 'whisper';
}
const useLocalVoice = () => voiceEngine() === 'local';

async function refreshWhisper() {
  state.whisper = await api.voice.whisper.status().catch(() => ({ available: false, models: [] }));
  return state.whisper;
}

async function toggleDictation() {
  if (state.rec?.transcribing || state.rec?.starting) return;
  if (state.rec) return stopDictation(true);
  if (!state.whisper) await refreshWhisper();
  const engine = voiceEngine();
  if (engine === 'whisper') return startWhisperDictation();
  if (engine === 'local') return startLocalDictation();
  return startCloudDictation();
}

/** The installed Whisper model to use, offering a one-time download of small.en when there is none. */
async function ensureWhisperModel() {
  const st = await refreshWhisper();
  const installed = st.models.filter((m) => m.installed);
  const chosen = installed.find((m) => m.id === voiceCfg().whisperModel) || installed.find((m) => m.default) || installed[0];
  if (chosen) return chosen.id;
  const m = st.models.find((x) => x.default) || st.models[0];
  const yes = confirm(`Dictation runs entirely on this computer with Whisper.\n\nDownload the ${m.name} model now? It's a one-time download of about ${m.size} MB from huggingface.co (whisper.cpp). After that, no internet is needed.\n\nOther models are in Settings → Voice.`);
  if (!yes) return null;
  const bar = h('i');
  const label = h('span.rec-hint', `Downloading Whisper ${m.name}…`);
  recStatus(h('span.dl-bar', bar), label, h('button.btn.btn-sm.btn-ghost', { on: { click: () => api.voice.whisper.cancel(m.id) } }, 'Cancel'));
  const off = api.on('voice:progress', (p) => {
    if (p.engine !== 'whisper' || p.id !== m.id || !p.total) return;
    bar.style.width = `${Math.min(100, (p.received / p.total) * 100)}%`;
    label.textContent = `Downloading Whisper ${m.name}… ${Math.round(p.received / 1e6)} / ${Math.round(p.total / 1e6)} MB`;
  });
  try {
    await api.voice.whisper.download(m.id);
    state.config = await api.config.update({ voice: { ...voiceCfg(), whisperModel: m.id } });
    toast(`Whisper ${m.name} installed. Dictation now works offline.`);
    return m.id;
  } finally {
    off();
    $('#rec-status').classList.add('hidden');
  }
}

async function startWhisperDictation() {
  state.rec = { starting: true };
  let stream;
  try {
    const id = await ensureWhisperModel();
    if (!id) { state.rec = null; return; }
    stream = await micStream();
    if (!stream) { state.rec = null; return; }
    // Load the model while the user talks, so it's ready when they stop.
    const warm = api.voice.whisper.warm(id).catch((e) => e);
    const capture = startPcmCapture(stream);
    const rec = state.rec = { whisper: true, id, stream, capture, warm, analyser: capture.analyser, started: Date.now() };
    if (voiceCfg().whisperLive !== false) startLiveWhisper(rec);
    showRecordingUI(rec, rec.live ? 'Speak — words appear as you talk · click mic to finish · Esc to cancel' : 'Listening — click mic or ⌘⇧D when done · Esc to cancel');
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    cleanupRecording();
    toast(e.name === 'NotAllowedError' ? 'Microphone access was denied.' : `Dictation failed: ${e.message || e}`, true);
  }
}

/** Live text while talking: draft transcriptions replace the selection in the message box. */
function startLiveWhisper(rec) {
  const ta = el.input;
  const orig = ta.value;
  const selStart = ta.selectionStart ?? orig.length, selEnd = ta.selectionEnd ?? orig.length;
  const before = orig.slice(0, selStart), after = orig.slice(selEnd);
  const punctuation = voiceCfg().spokenPunctuation !== false;
  const render = (raw) => {
    const text = punctuation ? applySpokenPunctuation(raw) : raw;
    const pre = before && text && !/\s$/.test(before) ? ' ' : '';
    const post = after && text && !/^\s/.test(after) ? ' ' : '';
    ta.value = before + pre + text + post + after;
    const caret = (before + pre + text).length;
    ta.setSelectionRange(caret, caret);
    autosize(); updateSend();
    return text;
  };
  ta.readOnly = true;
  ta.classList.add('dictating');
  const transcribe = async (audio) => {
    const warmErr = await rec.warm;
    if (warmErr instanceof Error) throw warmErr;
    return (await api.voice.whisper.transcribe(encodeWav(audio), { id: rec.id, language: voiceCfg().language })).text;
  };
  rec.live = createLiveWhisper({ samples: () => rec.capture.snapshot(), transcribe, onText: (t) => { if (state.rec === rec) render(t); } });
  rec.orig = orig;
  rec.render = render;
  rec.liveTranscribe = transcribe;
}

async function finishWhisperDictation(rec, keep) {
  cancelAnimationFrame(rec.raf);
  if (!keep) {
    rec.live?.cancel();
    rec.capture.cancel();
    if (rec.live) { el.input.value = rec.orig; autosize(); updateSend(); }
    cleanupRecording();
    return;
  }
  if (rec.live) return finishLiveWhisper(rec);
  rec.transcribing = true;
  $('#mic-btn').classList.remove('recording');
  $('#mic-btn').classList.add('busy');
  recStatus(h('span.spinner'), h('span.rec-hint', 'Transcribing…'));
  try {
    const samples = await rec.capture.stop();
    rec.stream.getTracks().forEach((t) => t.stop());
    if (samples.length < 16000 * 0.3 || peak(samples) < 0.01) { cleanupRecording(); toast('No speech detected.'); return; }
    const warmErr = await rec.warm;
    if (warmErr instanceof Error) throw warmErr;
    const r = await api.voice.whisper.transcribe(encodeWav(samples), { id: rec.id, language: voiceCfg().language });
    cleanupRecording();
    let text = r.text;
    if (voiceCfg().spokenPunctuation !== false) text = applySpokenPunctuation(text);
    if (!text) { toast('No speech detected.'); return; }
    insertAtCursor(text);
    if (voiceCfg().autoSend) submit();
  } catch (e) {
    cleanupRecording();
    toast(e.message || String(e), true);
  }
}

async function finishLiveWhisper(rec) {
  rec.transcribing = true;
  $('#mic-btn').classList.remove('recording');
  $('#mic-btn').classList.add('busy');
  recStatus(h('span.spinner'), h('span.rec-hint', 'Finishing…'));
  try {
    const samples = await rec.capture.stop();
    rec.stream.getTracks().forEach((t) => t.stop());
    const raw = await rec.live.finish(samples);
    const text = rec.render(raw);
    cleanupRecording();
    el.input.focus();
    if (!text) { el.input.value = rec.orig; autosize(); updateSend(); toast('No speech detected.'); return; }
    if (voiceCfg().autoSend) submit();
  } catch (e) {
    cleanupRecording();
    el.input.focus();
    toast(e.message || String(e), true);
  }
}

async function micStream() {
  const ok = await api.voice.askMic();
  if (!ok) { toast('Microphone access is off. Turn it on in System Settings → Privacy & Security → Microphone.', true); return null; }
  return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
}

function recStatus(...children) {
  const status = $('#rec-status');
  status.classList.remove('hidden');
  fill(status, ...children);
}

/** Recording indicator: dot, level meter, timer. */
function showRecordingUI(rec, hint) {
  $('#mic-btn').classList.remove('busy');
  $('#mic-btn').classList.add('recording');
  $('#mic-btn').title = 'Stop dictation (⌘⇧D) · Esc to cancel';
  const bars = Array.from({ length: 5 }, () => h('i'));
  const timeEl = h('span.rec-time', '0:00');
  recStatus(h('span.rec-dot'), h('span.rec-bars', bars), timeEl, h('span.rec-hint', hint));
  const data = new Uint8Array(rec.analyser.frequencyBinCount);
  const tick = () => {
    if (state.rec !== rec) return;
    rec.analyser.getByteFrequencyData(data);
    const level = data.reduce((a, b) => a + b, 0) / data.length / 255;
    bars.forEach((b, i) => { b.style.height = `${Math.max(3, Math.min(14, level * 40 * (0.6 + ((i * 37) % 5) / 6)))}px`; });
    const secs = Math.floor((Date.now() - rec.started) / 1000);
    timeEl.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    if (Date.now() - rec.started > MAX_RECORDING_MS) { stopDictation(true); return; }
    rec.raf = requestAnimationFrame(tick);
  };
  tick();
}

/** The installed offline model to use, offering a one-time download when there is none. */
async function ensureLocalModel() {
  const models = await api.voice.models();
  const installed = models.filter((m) => m.installed);
  const chosen = installed.find((m) => m.id === voiceCfg().localModel) || installed[0];
  if (chosen) return chosen.id;
  const lang = (navigator.language || 'en-US').toLowerCase();
  const guess = models.find((m) => m.id === lang) || models.find((m) => m.id === lang.split('-')[0]) || models.find((m) => m.id === 'en-us');
  const yes = confirm(`Dictation runs entirely on this computer with an offline speech model.\n\nDownload the ${guess.name} model now? It's a one-time download of about ${guess.size} MB from alphacephei.com (the Vosk project). After that, no internet is needed.\n\nOther languages, or importing your own model, are in Settings → Voice.`);
  if (!yes) return null;
  await downloadVoiceModel(guess);
  return guess.id;
}

async function downloadVoiceModel(m) {
  const bar = h('i');
  const label = h('span.rec-hint', `Downloading ${m.name} speech model…`);
  recStatus(h('span.dl-bar', bar), label, h('button.btn.btn-sm.btn-ghost', { on: { click: () => api.voice.cancelDownload(m.id) } }, 'Cancel'));
  const off = api.on('voice:progress', (p) => {
    if (p.id !== m.id || !p.total) return;
    bar.style.width = `${Math.min(100, (p.received / p.total) * 100)}%`;
    label.textContent = `Downloading ${m.name} speech model… ${Math.round(p.received / 1e6)} / ${Math.round(p.total / 1e6)} MB`;
  });
  try {
    await api.voice.download(m.id);
    const v = { ...voiceCfg(), localModel: m.id };
    state.config = await api.config.update({ voice: v });
    toast(`${m.name} speech model installed. Dictation now works offline.`);
  } finally {
    off();
    $('#rec-status').classList.add('hidden');
  }
}

async function startLocalDictation() {
  state.rec = { starting: true };
  let stream;
  try {
    const id = await ensureLocalModel();
    if (!id) { state.rec = null; return; }
    stream = await micStream();
    if (!stream) { state.rec = null; return; }
    if (!modelLoaded(id)) {
      $('#mic-btn').classList.add('busy');
      recStatus(h('span.spinner'), h('span.rec-hint', 'Loading speech model… (the first time takes a few seconds)'));
    }
    const model = await loadModel(api, id);
    // Live text: words replace the selection as they're recognized.
    const ta = el.input;
    const orig = ta.value;
    const selStart = ta.selectionStart ?? orig.length, selEnd = ta.selectionEnd ?? orig.length;
    const before = orig.slice(0, selStart), after = orig.slice(selEnd);
    const words = { committed: '', partial: '' };
    const punctuation = voiceCfg().spokenPunctuation !== false;
    const render = () => {
      const text = formatDictation([words.committed, words.partial].filter(Boolean).join(' '), before, { punctuation });
      const pre = before && text && !/\s$/.test(before) && !/^[.,?!:;\n]/.test(text) ? ' ' : '';
      const post = after && text && !/^\s/.test(after) ? ' ' : '';
      ta.value = before + pre + text + post + after;
      const caret = (before + pre + text).length;
      ta.setSelectionRange(caret, caret);
      autosize(); updateSend();
      return text;
    };
    ta.readOnly = true;
    ta.classList.add('dictating');
    const recognizer = startRecognizer(model, stream, {
      onPartial: (p) => { words.partial = p; render(); },
      onFinal: (t) => { words.committed = [words.committed, t].filter(Boolean).join(' '); words.partial = ''; render(); },
    });
    const rec = state.rec = { local: true, stream, recognizer, analyser: recognizer.analyser, started: Date.now(), orig, render, words };
    showRecordingUI(rec, 'Speak — words appear as you talk · click mic to finish · Esc to cancel');
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    cleanupRecording();
    toast(e.name === 'NotAllowedError' ? 'Microphone access was denied.' : `Dictation failed: ${e.message || e}`, true);
  }
}

async function startCloudDictation() {
  try {
    const stream = await micStream();
    if (!stream) return;
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const rec = state.rec = { stream, recorder, chunks, mime: recorder.mimeType || mime || 'audio/webm', started: Date.now(), ctx, analyser };
    recorder.start(250);
    showRecordingUI(rec, 'Click mic to finish · Esc to cancel');
  } catch (e) {
    cleanupRecording();
    toast(e.name === 'NotAllowedError' ? 'Microphone access was denied.' : `Couldn't start recording: ${e.message}`, true);
  }
}

function cleanupRecording() {
  const rec = state.rec;
  if (rec) {
    cancelAnimationFrame(rec.raf);
    rec.stream?.getTracks().forEach((t) => t.stop());
    rec.ctx?.close().catch(() => {});
  }
  state.rec = null;
  el.input.readOnly = false;
  el.input.classList.remove('dictating');
  $('#mic-btn').classList.remove('recording', 'busy');
  $('#mic-btn').title = 'Dictate (⌘⇧D)';
  $('#rec-status').classList.add('hidden');
}

async function stopDictation(keep) {
  const rec = state.rec;
  if (!rec || rec.starting) return;
  if (rec.whisper) return finishWhisperDictation(rec, keep);
  if (rec.local) {
    cancelAnimationFrame(rec.raf);
    if (!keep) {
      rec.recognizer.cancel();
      el.input.value = rec.orig;
      cleanupRecording();
      autosize(); updateSend();
      return;
    }
    rec.transcribing = true;
    $('#mic-btn').classList.remove('recording');
    $('#mic-btn').classList.add('busy');
    await rec.recognizer.stop(); // flushes the last words
    rec.words.partial = '';
    const text = rec.render();
    cleanupRecording();
    el.input.focus();
    if (!text) { toast('No speech detected.'); return; }
    if (voiceCfg().autoSend) submit();
    return;
  }
  const stopped = new Promise((r) => { rec.recorder.onstop = r; });
  if (rec.recorder.state !== 'inactive') rec.recorder.stop();
  await stopped;
  cancelAnimationFrame(rec.raf);
  rec.stream.getTracks().forEach((t) => t.stop());
  rec.ctx.close().catch(() => {});
  if (!keep || Date.now() - rec.started < 400) { cleanupRecording(); return; }
  rec.transcribing = true;
  $('#mic-btn').classList.remove('recording');
  $('#mic-btn').classList.add('busy');
  recStatus(h('span.spinner'), h('span.rec-hint', 'Transcribing…'));
  try {
    const blob = new Blob(rec.chunks, { type: rec.mime });
    const text = await api.voice.transcribe(new Uint8Array(await blob.arrayBuffer()), rec.mime.split(';')[0]);
    cleanupRecording();
    if (!text) { toast('No speech detected.'); return; }
    insertAtCursor(text);
    if (voiceCfg().autoSend) submit();
  } catch (e) {
    cleanupRecording();
    toast(e.message, true);
  }
}

function insertAtCursor(text) {
  const ta = el.input;
  const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? ta.value.length;
  const before = ta.value.slice(0, start), after = ta.value.slice(end);
  const pre = before && !/\s$/.test(before) ? ' ' : '';
  const post = after && !/^\s/.test(after) ? ' ' : '';
  ta.value = before + pre + text + post + after;
  const caret = (before + pre + text).length;
  ta.focus();
  ta.setSelectionRange(caret, caret);
  autosize(); updateSend();
}

// ------------------------------------------------------------------ connectors
async function refreshConnectors() {
  state.connectors = await api.connectors.list().catch(() => []);
  renderConnectorChips();
}

const connectorInfo = (id) => state.connectors.find((c) => c.id === id) || { id, name: id };

/** Chips in the message box for connectors added to this conversation. */
function renderConnectorChips() {
  const s = state.current;
  el.connectorChips.textContent = '';
  for (const id of s?.connectors || []) {
    const c = connectorInfo(id);
    const ok = c.connected;
    add(el.connectorChips, h('span.connector-chip' + (ok ? '' : '.off'), {
      title: ok ? `${c.name} is added to this conversation${c.email ? ` (${c.email})` : ''}` : `${c.name} is not connected. Click to set it up.`,
      on: { click: (e) => { if (!e.target.closest('.cc-x') && !ok) showSettings('connectors'); } },
    }, icon(id === 'gmail' ? 'mail' : id === 'github' ? 'branch' : id === 'gcal' ? 'calendar' : 'plug'), h('span', ok ? c.name : `${c.name} · not connected`),
    h('button.cc-x', { title: `Remove ${c.name} from this conversation`, on: { click: () => setConnector(id, false) } }, '×')));
  }
}

async function setConnector(id, on) {
  const s = state.current;
  if (!s) return;
  const cur = new Set(s.connectors || []);
  if (on) {
    const c = connectorInfo(id);
    if (!c.connected) { toast(`Connect ${c.name || id} first.`); showSettings('connectors'); return; }
    cur.add(id);
  } else cur.delete(id);
  s.connectors = [...cur];
  renderConnectorChips();
  el.input.focus();
  await api.session.update(s.id, { connectors: s.connectors }).catch((e) => toast(e.message, true));
}

function openAttachMenu() {
  refreshConnectors();
  const added = new Set(state.current?.connectors || []);
  openMenu($('#attach-btn'), {
    width: 280, alignLeft: true,
    items: () => [
      ...state.connectors.map((c) => ({
        section: 'Connectors', label: c.name, checked: added.has(c.id),
        desc: c.connected ? `${added.has(c.id) ? 'Added' : 'Add'} to this conversation · ${c.email}` : 'Not connected: set up in Settings',
        onSelect: () => (c.connected ? setConnector(c.id, !added.has(c.id)) : showSettings('connectors')),
      })),
      { section: 'Attach', label: 'Add files or images', desc: 'Text files are included; images are sent to the model', onSelect: async () => addAttachments(await api.attachments.pick('files')) },
      { section: 'Attach', label: 'Add folder', desc: 'Gives the agent the folder path and its contents', onSelect: async () => addAttachments(await api.attachments.pick('folder')) },
      { section: 'Attach', label: 'Mention a workspace file', desc: 'Type @ in the message to search', onSelect: () => { el.input.value += (el.input.value && !el.input.value.endsWith(' ') ? ' @' : '@'); el.input.focus(); updatePopup(); } },
    ],
    footer: 'You can also drag files and folders onto the message box, or paste images',
  });
}

// Popup (slash commands & @ mentions)
const updatePopup = debounce(async () => {
  const v = el.input.value;
  const pos = el.input.selectionStart;
  const before = v.slice(0, pos);
  let items = null, kind = null, range = null;
  if (/^\/\S*$/.test(before) && !state.subView) { // commands act on the session, not on a sub-agent
    kind = 'slash';
    items = SLASH.filter((c) => c.name.startsWith(before) && !(isChat(state.current) && CODE_ONLY_SLASH.includes(c.name))).map((c) => ({ label: c.name, desc: c.desc, insert: c.name + ' ' }));
    range = [0, pos];
  } else {
    const m = before.match(/(^|\s)@([^\s@]*)$/);
    if (m && state.current) {
      kind = 'mention';
      const files = isChat(state.current) ? [] : await api.workspace.files(state.current.cwd, m[2]).catch(() => []);
      const q = m[2].toLowerCase();
      const conns = state.connectors.filter((c) => !(state.current.connectors || []).includes(c.id) && (c.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)) || c.id.startsWith(q)) && q.length >= 1)
        .map((c) => ({ label: c.name, desc: c.connected ? 'Connector · add to this conversation' : 'Connector · not connected', insert: '', connector: c.id }));
      items = [...conns, ...files.slice(0, 30).map((f) => ({ label: f, desc: '', insert: '@' + f + ' ' }))];
      range = [pos - m[2].length - 1, pos];
    }
  }
  if (!items || !items.length) return closePopup();
  state.popup = { items, kind, range, sel: 0 };
  drawPopup();
}, 60);

function drawPopup() {
  const p = state.popup;
  el.popup.textContent = '';
  el.popup.classList.remove('hidden');
  p.items.forEach((it, i) => {
    add(el.popup, h('div.popup-item' + (i === p.sel ? '.sel' : ''), { on: { mousedown: (e) => { e.preventDefault(); p.sel = i; acceptPopup(); } } }, h('span.p-name', it.label), h('span.p-desc', it.desc)));
  });
  el.popup.children[p.sel]?.scrollIntoView({ block: 'nearest' });
}

function closePopup() { state.popup = null; el.popup.classList.add('hidden'); renderSuggestion(); }

function acceptPopup() {
  const p = state.popup;
  if (!p) return;
  const it = p.items[p.sel];
  const v = el.input.value;
  if (it.connector) {
    // "@gmail" adds the connector to the conversation instead of inserting text.
    el.input.value = v.slice(0, p.range[0]) + v.slice(p.range[1]);
    el.input.setSelectionRange(p.range[0], p.range[0]);
    closePopup(); autosize(); updateSend();
    setConnector(it.connector, true);
    return;
  }
  el.input.value = v.slice(0, p.range[0]) + it.insert + v.slice(p.range[1]);
  const caret = p.range[0] + it.insert.length;
  el.input.setSelectionRange(caret, caret);
  closePopup();
  autosize();
  updateSend();
}

// ------------------------------------------------------------------ modals
async function showSettings(tab) {
  state.config = await api.config.get();
  openSettings({
    api, config: state.config, toast, initialTab: tab,
    onConnectorsChanged: () => refreshConnectors(),
    onDataChanged: async () => {
      await refreshSessions();
      if (state.current && !state.sessions.find((x) => x.id === state.current.id) && state.current.messages.length) {
        state.current = null;
        if (state.sessions[0]) await openSession(state.sessions[0].id, { ask: false }); else await newSession({}, { ask: false });
      } else if (state.current) {
        state.current = await api.session.load(state.current.id).catch(() => state.current);
      }
    },
    onSaved: (cfg, { quiet } = {}) => {
      const dynChanged = (cfg.dynamicConversations === true) !== transcript.dynamic;
      state.config = cfg;
      transcript.setDynamic(cfg.dynamicConversations === true);
      // Turning it on: re-render so a long conversation starts with only its latest messages.
      if (dynChanged && cfg.dynamicConversations && state.current?.messages.length && !state.running.has(state.current.id)) renderTranscript();
      state.modelsByProvider = {};
      applyTheme(cfg);
      applyTypography(cfg);
      vizBg?.configure(cfg);
      document.documentElement.style.setProperty('--fs', (cfg.fontSize || 14) + 'px');
      if (state.current) { renderHeader(); renderInspector(); renderCtx(); refreshContextWindow(); if (!state.current.messages.length) renderTranscript(); }
      if (!quiet) toast('Settings saved'); // the dialog saves on every edit and shows its own status
    },
  });
}

function showHelp() {
  const rows = [
    ['Enter', 'Send message (while running: queue it for the next step)'], ['Shift+Enter', 'New line'], ['Esc', 'Interrupt the agent / deny pending approval'],
    ['↑ / ↓', 'Browse previous prompts (empty input)'], ['Shift+Tab', 'Cycle permission mode'], ['⌘N', 'New session'], ['⌘K', 'Search'], ['⇧⌘P', 'Command palette'],
    ['⌘B / ⌘I', 'Toggle sidebar / inspector'], ['⌘,', 'Settings'], ['@file', 'Mention a file'], ['Paste / drop', 'Attach images'],
  ];
  const back = h('div.modal-backdrop', { on: { mousedown: (e) => { if (e.target === back) back.remove(); } } },
    h('div.modal', { style: { width: 'min(560px, 92vw)' } },
      h('div.modal-head', h('h2', 'Shortcuts & commands'), h('button.btn.btn-icon', { on: { click: () => back.remove() } }, icon('x'))),
      h('div.modal-content',
        h('dl.kv', { style: { gridTemplateColumns: 'auto 1fr', marginBottom: '18px' } }, rows.flatMap(([k, v]) => [h('dt', h('span.kbd', k)), h('dd', { style: { textAlign: 'left' } }, v)])),
        h('dl.kv', { style: { gridTemplateColumns: 'auto 1fr' } }, SLASH.flatMap((c) => [h('dt.mono', c.name), h('dd', { style: { textAlign: 'left' } }, c.desc)])))));
  add($('#modal-root'), back);
}

function showPalette() {
  if ($('.palette')) return;
  const actions = [
    { label: 'New session', sub: '⌘N', run: () => newSession() },
    { label: 'New chat', sub: '⇧⌘N', run: () => newChat() },
    { label: 'Go to Chat', sub: '⌘1', run: () => switchArea('chat') },
    { label: 'Go to Code', sub: '⌘2', run: () => switchArea('code') },
    { label: 'Open folder as project…', sub: '⌘O', run: () => pickWorkspace() },
    { label: 'Settings', sub: '⌘,', run: () => showSettings() },
    { label: 'Search…', sub: '⌘K', run: () => showSearch() },
    { label: 'Scheduled tasks', sub: '/schedule', run: () => showScheduled() },
    ...(el.input.value.trim() ? [{ label: 'Schedule this prompt…', run: () => showScheduled({ prompt: el.input.value.trim() }) }] : []),
    { label: 'Compact conversation', run: () => runCommand('/compact') },
    { label: 'Rename session', sub: '/rename', run: () => renameSession(state.current?.id) },
    { label: 'Background tasks', sub: '/tasks', run: () => openTaskView() },
    ...(runningJobs().length ? [{ label: `Stop all background tasks (${runningJobs().length} running)`, run: () => runCommand('/stop all') }] : []),
    ...VIEWS.map((v) => ({ label: `Transcript view: ${v.label}`, sub: v.id === viewOf(state.current).id ? 'current' : '', run: () => setView(v.id) })),
    { label: 'Generate AGENTS.md (/init)', run: () => runCommand('/init') },
    { label: 'Export conversation', run: () => runCommand('/export') },
    { label: 'Toggle sidebar', sub: '⌘B', run: () => toggle('sidebar') },
    { label: 'Toggle inspector', sub: '⌘I', run: () => toggle('inspector') },
    { label: 'Toggle browser', sub: '⌘⇧B', run: () => browserPane?.toggle() },
    ...(isChat(state.current) ? [] : MODES.map((m) => ({ label: `Mode: ${m.label}`, sub: m.hint, run: () => setMode(m.id) }))),
    ...state.config.providers.flatMap((p) => (state.modelsByProvider[p.id] || []).map((m) => ({ label: `Model: ${m}`, sub: p.name, run: () => selectModel(p.id, m) }))),
    ...EFFORTS.map((e) => ({ label: `Thinking: ${e.label}`, sub: e.desc, run: () => setEffort(e.id) })),
    ...state.sessions.map((s) => ({ label: s.title, sub: isChat(s) ? 'Chat' : `Code · ${projectOf(s)?.name || basename(s.cwd)}`, run: () => openSession(s.id) })),
    ...(state.projects || []).map((p) => ({ label: `New session in ${p.name}`, sub: p.cwd, run: () => newSession({ projectId: p.id }) })),
    { label: 'New project…', run: () => addProject() },
  ];
  let sel = 0, filtered = actions;
  const input = h('input', { placeholder: 'Type a command, session or model…', spellcheck: false });
  const list = h('div.palette-list');
  const draw = () => {
    list.textContent = '';
    filtered.slice(0, 60).forEach((a, i) => add(list, h('div.palette-item' + (i === sel ? '.sel' : ''), { on: { mousedown: (e) => { e.preventDefault(); sel = i; go(); } } }, a.label, a.sub ? h('span.pi-sub', a.sub) : null)));
    list.children[sel]?.scrollIntoView({ block: 'nearest' });
  };
  const back = h('div.modal-backdrop', { on: { mousedown: (e) => { if (e.target === back) back.remove(); } } }, h('div.modal.palette', input, list));
  const go = () => { const a = filtered[sel]; back.remove(); a?.run(); };
  input.addEventListener('input', () => {
    const q = input.value.trim();
    filtered = q ? actions.map((a) => [a, fuzzy(q, a.label + ' ' + (a.sub || ''))]).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]).map(([a]) => a) : actions;
    sel = 0; draw();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, filtered.length - 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { e.preventDefault(); go(); }
    else if (e.key === 'Escape') { back.remove(); el.input.focus(); }
    e.stopPropagation();
  });
  add($('#modal-root'), back);
  draw();
  input.focus();
}

/** ⌘O: open a folder as a project (reusing the project that already has it) and start a session there. */
async function pickWorkspace() {
  const p = await api.projects.create({});
  if (!p) return;
  await refreshSessions();
  if (state.current && !state.current.messages.length && !isChat(state.current)) await moveSession(state.current.id, p.id);
  else await newSession({ projectId: p.id });
}

/** The folder chip in the header: which project this session belongs to. */
function workspaceMenu() {
  const s = state.current;
  if (!s) return;
  const cur = projectOf(s);
  openMenu(el.workspace, {
    alignLeft: true, width: 280, title: s.messages.length ? 'Move this session to' : 'Start this session in',
    items: () => [
      ...state.projects.map((p) => ({ label: p.name, desc: shortPath(p.cwd), checked: p.id === cur?.id, onSelect: () => p.id !== cur?.id && moveSession(s.id, p.id) })),
      { section: ' ', label: 'Open folder as project…', meta: '⌘O', onSelect: () => pickWorkspace() },
      { label: `Change ${cur?.name || 'project'} folder…`, onSelect: () => changeProjectFolder(cur) },
    ],
  });
}

let browserPane = null;

function toggle(which) {
  // No room for it beside the conversation: it opens over it instead, and that isn't a saved preference.
  if (el.app.classList.contains(`narrow-${which}`)) { el.app.classList.toggle(`peek-${which}`); return; }
  const cls = which === 'sidebar' ? 'no-sidebar' : 'no-inspector';
  el.app.classList.toggle(cls);
  api.config.update({ [which === 'sidebar' ? 'hideSidebar' : 'hideInspector']: el.app.classList.contains(cls) }).catch(() => {});
  updateLayout();
}

const MAIN_MIN = 420; // px the conversation keeps; a side panel that would leave less stops taking space
const BROWSER_MAIN_MIN = 480, BROWSER_MIN = 320; // with the browser open: the widths styles.css keeps for the conversation and the pane
/**
 * In a narrow window the side panels would crush the conversation and the composer. A panel that
 * doesn't fit (`narrow-…`) is taken out of the row; its toggle then shows it over the conversation
 * (`peek-…`) until something outside it is clicked. The inspector gives way first, then the sidebar.
 * The open browser pane counts too: it shrinks to its minimum before a side panel has to go.
 */
function updateLayout() {
  const css = getComputedStyle(document.documentElement);
  const px = (name, d) => parseFloat(css.getPropertyValue(name)) || d;
  const w = el.app.clientWidth, c = el.app.classList;
  const side = px('--sidebar-w', 260);
  const need = c.contains('show-browser') ? BROWSER_MAIN_MIN + BROWSER_MIN : MAIN_MIN;
  const narrowSide = w - side < need;
  const narrowInsp = w - (c.contains('no-sidebar') || narrowSide ? 0 : side) - px('--inspector-w', 300) < need;
  c.toggle('narrow-sidebar', narrowSide);
  c.toggle('narrow-inspector', narrowInsp);
  if (!narrowSide) c.remove('peek-sidebar');
  if (!narrowInsp) c.remove('peek-inspector');
  browserPane?.refresh(); // the page follows the pane to its new place
}

/** The scheduled tasks list, or the editor prefilled with `draft` ({ prompt, name, schedule }). */
function showScheduled(draft, { editId } = {}) {
  openScheduled({
    api, toast, draft, editId,
    getConfig: () => state.config,
    getProjects: () => state.projects || [],
    projectId: projectOf(state.current)?.id,
    openSession: (id) => openSession(id).catch((e) => toast(e.message, true)),
    modes: MODES, efforts: EFFORTS,
  });
}

/** The search window (⌘K, or Search in the sidebar). */
function showSearch() {
  if (menuIsOpen()) closeMenu();
  const mod = state.info?.platform === 'darwin' ? '⌘' : 'Ctrl+';
  openSearch({
    api, toast, mod, area: state.areas.area,
    sessions: () => state.sessions,
    projects: () => state.projects || [],
    projectName: (s) => projectOf(s)?.name || '',
    activity: (id) => { const a = sessionActivity(id); return a === 'waiting' || a === 'running' ? a : null; },
    openSession: (id) => openSession(id),
    openProject: async (p) => {
      // The project's latest session, or a new one there.
      if (p.collapsed) await toggleProject(p);
      const latest = state.sessions.filter((s) => !isChat(s) && projectOf(s)?.id === p.id).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (latest) await openSession(latest.id); else await newSession({ projectId: p.id });
      el.sessionList.querySelector(`.project-head[data-project-id="${CSS.escape(p.id)}"]`)?.scrollIntoView({ block: 'nearest' });
    },
    openTask: (t) => showScheduled(null, { editId: t.id }),
    compose: async (kind, text, projectId) => {
      if (kind === 'chat') await newChat(); else await newSession(projectId ? { projectId } : {});
      if (!text) return;
      el.input.value = text; autosize(); updateSend();
      await submit();
    },
    rename: async (kind, id, title) => {
      if (kind === 'project') { await api.projects.update(id, { name: title }); await refreshSessions(); if (state.current) renderHeader(); }
      else await setSessionTitle(id, title);
    },
    rowMenu: (anchor, kind, item, { open, rename, close, onClose }) => {
      if (kind === 'chat' || kind === 'session') return sessionMenu(anchor, state.sessions.find((x) => x.id === item.id) || item, { open, rename, onClose });
      if (kind === 'project') return projectMenu(anchor, item, state.sessions.filter((s) => !isChat(s) && projectOf(s)?.id === item.id).length, { open, rename, close, onClose });
      if (kind === 'task') {
        const act = (fn) => async () => { try { await fn(); } catch (err) { toast(err.message, true); } };
        return openMenu(anchor, {
          alignLeft: true, width: 220, onClose,
          items: () => [
            { label: 'Edit task…', meta: '↵', onSelect: open },
            { label: 'Run now', onSelect: act(() => api.scheduled.run(item.id)) },
            { label: item.enabled === false ? 'Turn on' : 'Turn off', onSelect: act(() => api.scheduled.update(item.id, { enabled: item.enabled === false })) },
            { section: ' ', label: 'Delete task', onSelect: act(async () => { if (confirm(`Delete the scheduled task “${item.name}”?`)) await api.scheduled.delete(item.id); }) },
          ],
        });
      }
    },
    actions: [
      { label: 'New session', icon: 'compose', kbd: `${mod}N`, tabs: ['all', 'sessions', 'projects'], run: () => newSession() },
      { label: 'New chat', icon: 'chat', kbd: `⇧${mod}N`, tabs: ['all', 'chats'], run: () => newChat() },
      { label: 'New scheduled task', icon: 'clock', tabs: ['all', 'scheduled'], run: () => showScheduled({}) },
      { label: 'New project…', icon: 'folder', tabs: ['all', 'projects'], run: () => addProject() },
      { label: 'Open settings', icon: 'gear', kbd: `${mod},`, tabs: ['all'], run: () => showSettings() },
    ],
  });
}

/** A file link was clicked: view it at the line, or (⌘/Ctrl-click) open it in the user's editor. */
function onFileLink(e) {
  const a = e.target.closest?.('a.file-link');
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  const cwd = state.current?.cwd;
  const path = a.dataset.file, line = a.dataset.line ? +a.dataset.line : null, end = a.dataset.end ? +a.dataset.end : null;
  if ((e.metaKey || e.ctrlKey) && !api.isWeb) { api.files.open(cwd, path, line).catch((err) => toast(err.message, true)); return; }
  showFile({ api, toast, cwd, path, line, end, editor: state.config?.editor || 'system', isWeb: !!api.isWeb, isMac: state.info?.platform === 'darwin' });
}

function onMenu(name) {
  ({
    'new-session': () => newSession(),
    'new-chat': () => newChat(),
    'area-chat': () => switchArea('chat'),
    'area-code': () => switchArea('code'),
    'open-workspace': () => pickWorkspace(),
    settings: () => showSettings(),
    'toggle-sidebar': () => toggle('sidebar'),
    'toggle-inspector': () => toggle('inspector'),
    'toggle-browser': () => browserPane?.toggle(),
    palette: () => showPalette(),
    search: () => showSearch(),
  })[name]?.();
}

// ------------------------------------------------------------------ bindings
function bindUi() {
  $('#new-session').addEventListener('click', () => newSession());
  $('#new-chat').addEventListener('click', () => newChat());
  for (const b of $('#area-tabs').children) b.addEventListener('click', () => switchArea(b.dataset.area).catch((e) => toast(e.message, true)));
  $('#area-tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const to = state.areas.area === 'chat' ? 'code' : 'chat';
    switchArea(to).catch(() => {});
    $(`#area-tabs [data-area="${to}"]`).focus();
  });
  $('#open-settings').addEventListener('click', () => showSettings());
  $('#open-scheduled').addEventListener('click', () => showScheduled());
  $('#open-search').addEventListener('click', () => showSearch());
  document.addEventListener('click', onFileLink, true);
  $('#toggle-sidebar').addEventListener('click', () => toggle('sidebar'));
  $('#toggle-inspector').addEventListener('click', () => toggle('inspector'));
  $('#toggle-browser').addEventListener('click', () => browserPane?.toggle());
  el.viewBtn.addEventListener('click', openViewMenu);
  $('#jump-bottom').addEventListener('click', () => transcript.scrollToBottom(true));
  el.workspace.addEventListener('click', () => workspaceMenu());
  el.ctx.addEventListener('click', () => showContext(el.ctx));
  el.modelBtn.addEventListener('click', () => openModelMenu());
  el.effortBtn.addEventListener('click', () => openEffortMenu());
  el.modeBtn.addEventListener('click', () => openModeMenu());

  el.title.addEventListener('dblclick', () => {
    el.title.contentEditable = 'true';
    el.title.focus();
    document.getSelection().selectAllChildren(el.title);
  });
  const commitTitle = async () => {
    if (el.title.contentEditable !== 'true') return;
    el.title.contentEditable = 'false';
    const t = el.title.textContent.trim();
    if (!t || t === state.current.title) { el.title.textContent = state.current.title || (isChat(state.current) ? 'New chat' : 'New session'); return; }
    await setSessionTitle(state.current.id, t);
  };
  el.title.addEventListener('blur', commitTitle);
  el.title.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); el.title.blur(); } if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); el.title.textContent = state.current.title || 'New session'; el.title.contentEditable = 'false'; el.title.blur(); } });

  el.input.addEventListener('input', () => { autosize(); updateSend(); updatePopup(); renderSuggestion(); });
  // Typing plays the visualizer background, like sound in Soundwave (shortcuts don't).
  el.input.addEventListener('keydown', (e) => { if (!e.metaKey && !e.ctrlKey && !e.isComposing) vizBg?.key(e.key); });
  el.input.addEventListener('compositionend', (e) => vizBg?.text(e.data)); // IME input
  el.input.addEventListener('keydown', (e) => {
    if (state.popup) {
      if (e.key === 'ArrowDown') { state.popup.sel = (state.popup.sel + 1) % state.popup.items.length; drawPopup(); e.preventDefault(); return; }
      if (e.key === 'ArrowUp') { state.popup.sel = (state.popup.sel - 1 + state.popup.items.length) % state.popup.items.length; drawPopup(); e.preventDefault(); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && state.popup.kind === 'mention')) { e.preventDefault(); acceptPopup(); return; }
      if (e.key === 'Enter' && state.popup.kind === 'slash') {
        const it = state.popup.items[state.popup.sel];
        const typed = el.input.value.trim();
        closePopup();
        if (typed !== it.label.trim()) { e.preventDefault(); el.input.value = it.insert; autosize(); updateSend(); return; }
      }
      if (e.key === 'Escape') { closePopup(); e.preventDefault(); e.stopPropagation(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); return; }
    if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); cycleMode(); return; }
    // Tab accepts the suggestion, or completes it when what's typed is its start; → does the same with the caret at the end.
    const atEnd = el.input.selectionStart === el.input.value.length && el.input.selectionEnd === el.input.value.length;
    if ((e.key === 'Tab' || (e.key === 'ArrowRight' && atEnd)) && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && acceptSuggestion()) { e.preventDefault(); return; }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && state.history.length && (!el.input.value || state.historyIdx !== -1) && !el.input.value.includes('\n')) {
      e.preventDefault();
      state.historyIdx = Math.max(-1, Math.min(state.history.length - 1, state.historyIdx + (e.key === 'ArrowUp' ? 1 : -1)));
      el.input.value = state.historyIdx === -1 ? '' : state.history[state.historyIdx];
      autosize(); updateSend();
    }
  });
  el.input.addEventListener('blur', () => setTimeout(closePopup, 150));
  el.input.addEventListener('scroll', () => { el.ghost.scrollTop = el.input.scrollTop; });
  el.input.addEventListener('paste', (e) => {
    vizBg?.text(e.clipboardData?.getData('text/plain'));
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); addImageFiles(files); }
  });
  el.composer.addEventListener('dragover', (e) => { e.preventDefault(); el.composer.classList.add('dragover'); });
  el.composer.addEventListener('dragleave', () => el.composer.classList.remove('dragover'));
  el.composer.addEventListener('drop', (e) => {
    e.preventDefault();
    el.composer.classList.remove('dragover');
    const files = [...e.dataTransfer.files];
    const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) api.attachments.resolve(paths).then(addAttachments).catch((err) => toast(err.message, true));
    else addImageFiles(files.filter((f) => f.type.startsWith('image/'))); // e.g. images dragged from a browser
  });
  $('#attach-btn').addEventListener('click', () => openAttachMenu());
  $('#mic-btn').addEventListener('click', () => toggleDictation());
  el.send.addEventListener('click', () => {
    const running = state.current && state.running.has(state.current.id);
    if (running && !el.input.value.trim() && !state.attachments.length) api.session.abort(state.current.id);
    else submit();
  });

  document.addEventListener('keydown', (e) => {
    if ($('.modal-backdrop') || menuIsOpen()) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && (e.key === 'd' || e.key === 'D')) { e.preventDefault(); toggleDictation(); return; }
    if (e.key === 'Escape' && state.rec && !state.rec.transcribing) { e.preventDefault(); stopDictation(false); return; }
    if (e.key === 'Escape') {
      if (state.popup) return;
      const perm = transcript.firstPermission();
      if (perm) { perm.respond('deny'); e.preventDefault(); return; }
      if (state.current && state.running.has(state.current.id)) { api.session.abort(state.current.id); e.preventDefault(); }
      return;
    }
    if (e.key === 'Enter' && !mod && document.activeElement !== el.input && !(document.activeElement instanceof HTMLInputElement) && !(document.activeElement instanceof HTMLTextAreaElement)) {
      const perm = transcript.firstPermission();
      // Sending (e.g. an email) needs a click on Send, never a stray Enter.
      if (perm && perm.kind !== 'send') { perm.respond('allow'); e.preventDefault(); }
    }
    if (e.key === 'Enter' && document.activeElement === el.input && !el.input.value.trim() && !state.attachments.length) {
      const perm = transcript.firstPermission();
      if (perm && perm.kind !== 'send') { perm.respond('allow'); e.preventDefault(); e.stopImmediatePropagation(); }
    }
    if (mod && !e.shiftKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); showSearch(); }
    if (mod && e.shiftKey && (e.key === 'p' || e.key === 'P')) { e.preventDefault(); showPalette(); }
    if (mod && e.key === 'l') { e.preventDefault(); el.input.focus(); }
    if (!mod && !e.altKey && e.key.length === 1 && document.activeElement === document.body) el.input.focus();
  }, true);

  // Resizers
  const resizer = (id, varName, cfgKey, dir) => {
    const r = $(id);
    r.addEventListener('mousedown', (e) => {
      e.preventDefault();
      r.classList.add('active');
      const startX = e.clientX;
      const target = dir > 0 ? $('#sidebar') : el.inspector;
      const startW = target.getBoundingClientRect().width;
      let w = startW;
      const move = (ev) => { w = Math.max(180, Math.min(560, startW + (ev.clientX - startX) * dir)); document.documentElement.style.setProperty(varName, w + 'px'); };
      const up = () => { r.classList.remove('active'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); api.config.update({ [cfgKey]: Math.round(w) }).catch(() => {}); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  };
  resizer('#sidebar-resizer', '--sidebar-w', 'sidebarWidth', 1);
  resizer('#inspector-resizer', '--inspector-w', 'inspectorWidth', -1);
  // The browser pane: wider range than the side panels, keeping room for the chat.
  const br = $('#browser-resizer');
  br.addEventListener('mousedown', (e) => {
    e.preventDefault();
    br.classList.add('active');
    document.documentElement.classList.add('resizing-browser');
    const startX = e.clientX, startW = $('#browser-pane').getBoundingClientRect().width;
    let w = startW;
    const move = (ev) => { w = Math.max(320, Math.min(window.innerWidth - 500, startW - (ev.clientX - startX))); document.documentElement.style.setProperty('--browser-w', w + 'px'); browserPane?.refresh(); };
    const up = () => { br.classList.remove('active'); document.documentElement.classList.remove('resizing-browser'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); api.config.update({ browserWidth: Math.round(w) }).catch(() => {}); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

function cycleMode() {
  if (isChat(state.current)) return;
  const i = MODES.findIndex((m) => m.id === state.current.mode);
  setMode(MODES[(i + 1) % MODES.length].id);
}

init().catch((e) => {
  console.error(e);
  add(document.body, h('pre', { style: { color: 'red', padding: '20px' } }, String(e.stack || e)));
});
