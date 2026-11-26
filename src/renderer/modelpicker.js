// The model picker: search, provider tabs, recent models, models grouped by provider with a
// maker monogram, loading and error states per provider, and keyboard control.
import { h, icon, add, fuzzy, escapeHtml } from './util.js';
import { openPopover, closeMenu } from './menu.js';

// Who makes a model, from its id ("anthropic/claude-…", "gpt-4.1", "llama-3.3-70b"…).
const MAKERS = [
  [/claude|anthropic/i, 'Anthropic', 'A', 'var(--hl-num)'],
  [/^(openai\/)?(gpt|o\d|chatgpt|codex|text-embedding|whisper|davinci)|openai/i, 'OpenAI', 'O', 'var(--green)'],
  [/gemini|gemma|google|palm/i, 'Google', 'G', 'var(--blue)'],
  [/llama|meta/i, 'Meta', 'M', 'var(--hl-fn)'],
  [/mistral|mixtral|codestral|devstral|magistral|ministral|pixtral/i, 'Mistral', 'M', 'var(--yellow)'],
  [/deepseek/i, 'DeepSeek', 'D', 'var(--blue)'],
  [/qwen|qwq|alibaba/i, 'Qwen', 'Q', 'var(--hl-kw)'],
  [/grok|x-ai|xai/i, 'xAI', 'X', 'var(--text)'],
  [/kimi|moonshot/i, 'Moonshot', 'K', 'var(--hl-attr)'],
  [/glm|zhipu|z-ai/i, 'Zhipu', 'Z', 'var(--hl-type)'],
  [/phi-|microsoft/i, 'Microsoft', 'M', 'var(--blue)'],
  [/command|cohere|aya/i, 'Cohere', 'C', 'var(--hl-str)'],
  [/nemotron|nvidia/i, 'NVIDIA', 'N', 'var(--green)'],
];
export function makerOf(id) {
  const s = String(id || '');
  for (const [re, name, letter, color] of MAKERS) if (re.test(s)) return { name, letter, color };
  const pre = s.includes('/') ? s.split('/')[0] : '';
  return { name: pre || '', letter: (pre || s || '?').replace(/[^a-z0-9]/gi, '').charAt(0).toUpperCase() || '?', color: 'var(--text-3)' };
}

/** The maker's letter in its colour (a CSS variable, which h()'s style object can't set). */
export function monogram(mk, cls = 'mp-mono') {
  const el = h('span.' + cls, mk.letter);
  el.style.setProperty('--mono-c', mk.color);
  el.title = mk.name || '';
  return el;
}

/** Plain words for a model list that couldn't be fetched. */
function friendlyError(msg, p) {
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|network/i.test(msg)) return `Can’t reach ${p.baseURL || 'this provider'}. Is it running?`;
  if (/HTTP 401|HTTP 403|unauthori[sz]ed|invalid.*key/i.test(msg)) return 'The API key was rejected. Check it in Settings → Providers.';
  if (/HTTP 404/.test(msg)) return 'This provider has no model list (/models). Type a model name in Settings → Providers.';
  if (/abort|timed? ?out/i.test(msg)) return 'The provider took too long to answer.';
  return msg;
}

/** "anthropic/claude-sonnet-4.5:beta" -> "claude-sonnet-4.5" with ":beta" as a tag. */
function nameParts(id) {
  let s = String(id || '').split('/').pop();
  let tag = '';
  const m = s.match(/^(.*?)[:@](\w[\w.-]*)$/);
  if (m) { s = m[1]; tag = m[2]; }
  return { name: s, tag };
}

// Recently picked models (per browser profile; a convenience, so failures are ignored).
const RECENT_KEY = 'operator.recentModels';
function recentModels() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; } }
export function rememberModel(providerId, model) {
  try {
    const list = recentModels().filter((r) => !(r.providerId === providerId && r.model === model));
    list.unshift({ providerId, model });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 8)));
  } catch {}
}

/** Highlight the characters of `q` that fuzzy-match in `text`. */
function marked(text, q) {
  if (!q) return escapeHtml(text);
  const lt = text.toLowerCase(), lq = q.toLowerCase();
  const at = lt.indexOf(lq);
  if (at >= 0) return `${escapeHtml(text.slice(0, at))}<mark>${escapeHtml(text.slice(at, at + q.length))}</mark>${escapeHtml(text.slice(at + q.length))}`;
  let j = 0, out = '';
  for (let i = 0; i < text.length; i++) {
    if (j < lq.length && lt[i] === lq[j]) { out += `<mark>${escapeHtml(text[i])}</mark>`; j++; } else out += escapeHtml(text[i]);
  }
  return out;
}

/**
 * @param {HTMLElement} anchor
 * @param {object} o
 * @param {Array} o.providers       [{ id, name, baseURL, defaultModel }]
 * @param {string} o.providerId      current provider
 * @param {string} o.model           current model
 * @param {(p) => Promise<{list: string[], error?: string}>} o.load
 * @param {(providerId, model) => void} o.onSelect
 * @param {() => void} o.onReload    forget cached lists
 * @param {() => void} o.onSettings
 */
export function openModelPicker(anchor, o) {
  const state = new Map(); // providerId -> { list, error, loading }
  let tab = 'all';
  let sel = 0;
  let selKey = `${o.providerId}|${o.model}`; // the highlighted model, kept while lists load and reorder
  let rows = []; // selectable rows in display order: { providerId, model }
  const ordered = [o.providers.find((p) => p.id === o.providerId), ...o.providers.filter((p) => p.id !== o.providerId)].filter(Boolean);
  const pname = (p) => p.name || p.baseURL || 'Provider';

  const input = h('input.mp-search', { placeholder: 'Search models', spellcheck: false, autocomplete: 'off' });
  const tabs = h('div.mp-tabs');
  const list = h('div.mp-list');
  const count = h('span.mp-count');
  const el = h('div.menu.mp',
    h('div.mp-head', icon('search', 'mp-search-icon'), input, count),
    ordered.length > 1 ? tabs : null,
    list,
    h('div.mp-foot',
      h('span.mp-keys', h('kbd', '↑'), h('kbd', '↓'), ' move', h('kbd', '↵'), ' select', ordered.length > 1 ? [h('kbd', 'tab'), ' provider'] : null),
      h('span.mp-foot-actions',
        h('button.mp-link', { title: 'Fetch every provider’s model list again', on: { mousedown: (e) => { e.preventDefault(); reload(); } } }, icon('undo'), 'Reload'),
        h('button.mp-link', { on: { mousedown: (e) => { e.preventDefault(); closeMenu(); o.onSettings(); } } }, icon('gear'), 'Providers'))));

  const loadOne = async (p) => {
    state.set(p.id, { loading: true, list: state.get(p.id)?.list || [] });
    draw();
    const r = await o.load(p).catch((e) => ({ list: [], error: e.message }));
    state.set(p.id, { list: r.list || [], error: r.error ? friendlyError(r.error, p) : '' });
    if (el.isConnected) draw();
  };
  const reload = () => { o.onReload(); for (const p of ordered) loadOne(p); };

  const drawTabs = () => {
    tabs.textContent = '';
    const mk = (id, label, n) => h('button.mp-tab' + (tab === id ? '.on' : ''), { on: { mousedown: (e) => { e.preventDefault(); tab = id; sel = 0; selKey = null; draw(); input.focus(); } } }, label, n != null ? h('span.mp-tab-n', String(n)) : null);
    add(tabs, mk('all', 'All'));
    for (const p of ordered) add(tabs, mk(p.id, pname(p), state.get(p.id)?.list?.length ?? null));
  };

  function draw() {
    const q = input.value.trim();
    drawTabs();
    list.textContent = '';
    rows = [];
    let shown = 0;
    const row = (p, model, { recent = false } = {}) => {
      const isCur = p.id === o.providerId && model === o.model;
      const mk = makerOf(model);
      const { name, tag } = nameParts(model);
      const idx = rows.length;
      rows.push({ providerId: p.id, model });
      const sub = [mk.name, (tab === 'all' || recent) && ordered.length > 1 ? pname(p) : null].filter(Boolean);
      return h('div.mp-row' + (idx === sel ? '.sel' : '') + (isCur ? '.cur' : ''), {
        title: `${model}\n${pname(p)}`,
        on: { mousemove: () => { if (sel !== idx) { sel = idx; selKey = `${p.id}|${model}`; mark(); } }, mousedown: (e) => { e.preventDefault(); pick(idx); } },
      },
      monogram(mk),
      h('div.mp-text',
        h('div.mp-name', h('span', { html: marked(name, q) }), tag ? h('span.mp-tag', tag) : null),
        sub.length ? h('div.mp-sub', sub.join(' · ')) : null),
      model === p.defaultModel && !isCur ? h('span.mp-pill', 'Default') : null,
      isCur ? h('span.mp-check', icon('check')) : null);
    };

    // Recent models (only unfiltered, on All).
    if (!q && tab === 'all') {
      const recent = recentModels().filter((r) => ordered.some((p) => p.id === r.providerId) && !(r.providerId === o.providerId && r.model === o.model)).slice(0, 3);
      if (recent.length) {
        add(list, h('div.mp-section', 'Recent'));
        for (const r of recent) add(list, row(ordered.find((p) => p.id === r.providerId), r.model, { recent: true }));
      }
    }
    // Names that contain the search text win; letters scattered through a name only count when nothing contains it.
    const ql = q.toLowerCase();
    const anyExact = !!q && ordered.some((p) => (tab === 'all' || tab === p.id) && [p.id === o.providerId ? o.model : null, p.defaultModel, ...(state.get(p.id)?.list || [])].some((m) => m && m.toLowerCase().includes(ql)));
    for (const p of ordered) {
      if (tab !== 'all' && tab !== p.id) continue;
      const st = state.get(p.id) || { loading: true, list: [] };
      let ids = [...new Set([p.id === o.providerId ? o.model : null, p.defaultModel, ...(st.list || [])].filter(Boolean))];
      if (q) ids = ids.filter((m) => !anyExact || m.toLowerCase().includes(ql) || makerOf(m).name.toLowerCase().includes(ql)).map((m) => [m, fuzzy(q, `${m} ${makerOf(m).name}`)]).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]).map(([m]) => m);
      else ids.sort((a, b) => (b === o.model && p.id === o.providerId) - (a === o.model && p.id === o.providerId) || (b === p.defaultModel) - (a === p.defaultModel) || a.localeCompare(b));
      if (q && !ids.length && !st.error) continue;
      add(list, h('div.mp-section', h('span', pname(p)), p.id === o.providerId ? h('span.mp-section-cur', 'In use') : null,
        st.loading ? h('span.mp-spin') : null));
      if (st.error) add(list, h('div.mp-error', icon('x'), h('span', st.error.length > 140 ? st.error.slice(0, 140) + '…' : st.error),
        h('button.mp-link', { on: { mousedown: (e) => { e.preventDefault(); loadOne(p); } } }, 'Retry')));
      if (st.loading && !ids.length) { for (let i = 0; i < 3; i++) add(list, h('div.mp-skel', h('span.mp-mono.skel'), h('span.mp-skel-bar', { style: { width: `${50 + i * 12}%` } }))); }
      if (!st.loading && !st.error && !ids.length) add(list, h('div.mp-empty', 'This provider didn’t list any models'));
      for (const m of ids.slice(0, q ? 60 : 400)) { add(list, row(p, m)); shown++; }
      if (ids.length > 400 && !q) add(list, h('div.mp-empty', `${ids.length - 400} more: search to find them`));
    }
    if (!rows.length && q) add(list, h('div.mp-empty', `No models match “${q}”`));
    const total = ordered.reduce((n, p) => n + (state.get(p.id)?.list?.length || 0), 0);
    count.textContent = q ? `${shown}` : total ? `${total}` : '';
    const k = selKey ? rows.findIndex((r) => `${r.providerId}|${r.model}` === selKey) : -1;
    sel = k >= 0 ? k : Math.min(sel, Math.max(0, rows.length - 1));
    mark();
  }

  // Move the highlight without rebuilding the list.
  function mark() {
    if (rows[sel]) selKey = `${rows[sel].providerId}|${rows[sel].model}`;
    const els = list.querySelectorAll('.mp-row');
    els.forEach((e, i) => e.classList.toggle('sel', i === sel));
    els[sel]?.scrollIntoView({ block: 'nearest' });
  }
  function pick(i) {
    const r = rows[i];
    if (!r) return;
    closeMenu();
    rememberModel(r.providerId, r.model);
    o.onSelect(r.providerId, r.model);
  }

  input.addEventListener('input', () => { sel = 0; selKey = null; draw(); });
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); sel = Math.min(sel + 1, rows.length - 1); mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); sel = Math.max(sel - 1, 0); mark(); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); pick(sel); }
    else if (e.key === 'Tab' && ordered.length > 1) {
      e.preventDefault(); e.stopPropagation();
      const ids = ['all', ...ordered.map((p) => p.id)];
      tab = ids[(ids.indexOf(tab) + (e.shiftKey ? ids.length - 1 : 1)) % ids.length];
      sel = 0; selKey = null; draw();
    }
  };
  const pop = openPopover(anchor, el, { onKey, width: 420 });
  if (!pop) return;
  // Start on the current model.
  draw();
  for (const p of ordered) loadOne(p);
  pop.place();
  input.focus();
}
