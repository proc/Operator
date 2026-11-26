// Context breakdown popover: what is filling the context window, by category.
import { h, icon, fill, add } from './util.js';

const COLORS = {
  messages: 'var(--blue)',
  tools: 'var(--accent)',
  connectors: 'var(--hl-type)',
  mcp: 'var(--green)',
  system: 'var(--yellow)',
  project: 'var(--hl-kw)',
  custom: 'var(--hl-attr)',
  mcpInstructions: 'var(--hl-num)',
};
const SOURCES = {
  endpoint: 'Window reported by the endpoint',
  ollama: 'Window reported by Ollama',
  lmstudio: 'Window reported by LM Studio',
  known: 'Window from known model specs',
  learned: 'Window learned from an API error',
  override: 'Window set manually',
  fallback: 'Window size unknown, using a fallback',
};

const fmt = (n) => {
  n = Math.max(0, Math.round(n || 0));
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 100000 ? 1 : 0).replace(/\.0$/, '')}K`;
  return `${(n / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
};
const pct = (n, win) => (n > 0 ? `${((n / win) * 100).toFixed(1)}%` : '—');

/**
 * The multicoloured usage bar: one segment per category, plus the autocompact buffer
 * at the end of the window. Shared by the breakdown popover and the side panel.
 * @param {object} d  breakdown from the main process
 * @param {string} [cls]  extra class for the bar
 */
export function contextBar(d, cls = '') {
  const win = d.window || 1;
  const cats = d.categories.filter((c) => c.tokens > 0);
  const bar = h('div.ctx-bar' + (cls ? '.' + cls : ''),
    cats.map((c) => h('i', { style: { width: `${(c.tokens / win) * 100}%`, background: COLORS[c.key] }, title: `${c.label}: ${fmt(c.tokens)}` })),
    d.buffer ? h('i.buffer', { style: { width: `${(d.buffer / win) * 100}%` }, title: `Autocompact buffer: ${fmt(d.buffer)}` }) : null);
  // The buffer sits at the end of the window, where compaction kicks in.
  if (d.buffer) bar.lastChild.style.marginLeft = 'auto';
  return bar;
}

let open = null;

export function closeContextPanel() {
  if (!open) return;
  open.el.remove();
  open.anchor.classList.remove('open');
  document.removeEventListener('mousedown', open.onDown, true);
  document.removeEventListener('keydown', open.onKey, true);
  window.removeEventListener('resize', open.place);
  open = null;
}

/**
 * @param {HTMLElement} anchor
 * @param {() => Promise<object>} load  returns the breakdown from the main process
 * @param {{onCompact: () => void, canCompact: boolean}} opts
 */
export function openContextPanel(anchor, load, { onCompact, canCompact } = {}) {
  if (open?.anchor === anchor) { closeContextPanel(); return; }
  closeContextPanel();
  const el = h('div.ctx-panel', { role: 'dialog', 'aria-label': 'Context usage' }, h('div.ctx-loading', 'Measuring context…'));
  add(document.body, el);
  anchor.classList.add('open');
  const expanded = new Set();

  const place = () => {
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    el.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
    const below = r.top < window.innerHeight / 2;
    if (below) { el.style.top = r.bottom + 8 + 'px'; el.style.bottom = ''; el.style.maxHeight = window.innerHeight - r.bottom - 20 + 'px'; }
    else { el.style.bottom = window.innerHeight - r.top + 8 + 'px'; el.style.top = ''; el.style.maxHeight = r.top - 20 + 'px'; }
  };
  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closeContextPanel(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeContextPanel(); } };
  document.addEventListener('mousedown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', place);
  open = { el, anchor, onDown, onKey, place };
  place();

  const render = (d) => {
    const win = d.window || 1;
    const usedPct = Math.min(100, (d.used / win) * 100);
    const cats = d.categories.filter((c) => c.tokens > 0 || c.key === 'messages');

    const bar = contextBar(d);

    const row = (c) => {
      const kids = c.children?.filter((k) => k.tokens > 0) || [];
      const canOpen = kids.length > 0;
      const isOpen = expanded.has(c.key);
      const head = h('div.ctx-row' + (canOpen ? '.expandable' : ''),
        { title: c.hint || '', on: canOpen ? { click: () => { isOpen ? expanded.delete(c.key) : expanded.add(c.key); render(d); } } : {} },
        h('span.ctx-swatch', { style: { background: COLORS[c.key] } }),
        h('span.ctx-label' + (canOpen || c.hint ? '.dotted' : ''), c.label, canOpen ? icon('chevron', 'ctx-chev' + (isOpen ? ' open' : '')) : null),
        h('span.ctx-num', fmt(c.tokens)),
        h('span.ctx-pct', pct(c.tokens, win)));
      if (!canOpen || !isOpen) return head;
      const sorted = [...kids].sort((a, b) => b.tokens - a.tokens);
      const mono = c.key === 'tools' || c.key === 'mcp' || c.key === 'mcpInstructions' || c.key === 'connectors';
      return [head, h('div.ctx-children', sorted.map((k) => h('div.ctx-child',
        h('span.ctx-label' + (mono ? '.mono' : ''), k.label, k.count ? h('small', ` ×${k.count}`) : null),
        h('span.ctx-num', fmt(k.tokens)),
        h('span.ctx-pct', pct(k.tokens, win)))))];
    };
    const plain = (label, tokens, cls, showPct = true) => h('div.ctx-row', h('span.ctx-swatch.' + cls), h('span.ctx-label', label), h('span.ctx-num', fmt(tokens)), h('span.ctx-pct', showPct ? pct(tokens, win) : '—'));

    const largestKey = 'largest';
    const largest = d.largest?.length ? [
      h('div.ctx-row.expandable.ctx-sub', { on: { click: () => { expanded.has(largestKey) ? expanded.delete(largestKey) : expanded.add(largestKey); render(d); } } },
        icon('chevron', 'ctx-chev lead' + (expanded.has(largestKey) ? ' open' : '')),
        h('span.ctx-label', 'Largest tool results'),
        h('span.ctx-num', ''), h('span.ctx-pct', String(d.largest.length))),
      expanded.has(largestKey) ? h('div.ctx-children', d.largest.map((b) => h('div.ctx-child', h('span.ctx-label.mono', b.label), h('span.ctx-num', fmt(b.tokens)), h('span.ctx-pct', pct(b.tokens, win))))) : null,
    ] : null;

    fill(el, 
      h('div.ctx-head', h('span.ctx-title', 'Context'), h('button.ctx-close', { title: 'Close', on: { click: closeContextPanel } }, icon('x'))),
      h('div.ctx-summary', h('span.ctx-used', `${Math.round(usedPct)}% used`), h('span.ctx-total', `${d.exact ? '' : '≈ '}${fmt(d.used)} / ${fmt(win)}`)),
      bar,
      h('div.ctx-rows', cats.map(row)),
      h('div.ctx-gap'),
      d.autoCompact ? plain('Autocompact buffer', d.buffer, 'buffer') : null,
      plain('Free space', d.free, 'free'),
      ...(largest || []).filter(Boolean),
      h('div.ctx-foot',
        h('span', `${SOURCES[d.source] || 'Window size'}${d.autoCompact ? ` · auto-compacts at ${Math.round(d.threshold * 100)}%` : ' · auto-compact off'}${d.exact ? '' : ' · estimated'}`),
        h('button.btn.btn-sm', { disabled: !canCompact, on: { click: () => { closeContextPanel(); onCompact?.(); } } }, 'Compact')),
    );
    place();
  };

  load().then((d) => { if (open?.el === el) render(d); }).catch((e) => { if (open?.el === el) { fill(el, h('div.ctx-loading', `Couldn't measure context: ${e.message}`)); place(); } });
}
