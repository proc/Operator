// Anchored popover menu with optional search, sections, checkmarks and keyboard nav.
import { h, icon, fuzzy, add } from './util.js';

let open = null;

export function closeMenu() {
  if (!open) return;
  open.el.remove();
  document.removeEventListener('mousedown', open.onDown, true);
  document.removeEventListener('keydown', open.onKey, true);
  open.anchor.classList.remove('open');
  const onClose = open.onClose;
  open = null;
  onClose?.();
}

/**
 * @param {HTMLElement} anchor
 * @param {object} o
 * @param {string} [o.title]
 * @param {boolean} [o.search]
 * @param {() => Array|Promise<Array>} o.items  [{label, desc, checked, section, meta, onSelect, disabled}]
 * @param {string} [o.footer]
 */
export function openMenu(anchor, o) {
  const reopen = open?.anchor === anchor;
  closeMenu();
  if (reopen) return;
  let all = [];
  let filtered = [];
  let sel = 0;
  const list = h('div.menu-list');
  const input = o.search ? h('input.menu-search', { placeholder: o.searchPlaceholder || 'Search…', spellcheck: false }) : null;
  const el = h('div.menu', o.title ? h('div.menu-title', o.title) : null, input, list, o.footer ? h('div.menu-footer', o.footer) : null);
  if (o.width) el.style.width = o.width + 'px';

  const selectable = () => filtered.filter((it) => !it.disabled && it.onSelect);
  const draw = () => {
    list.textContent = '';
    let section = null;
    const sels = selectable();
    if (!filtered.length) add(list, h('div.menu-empty', all.loading ? 'Loading…' : 'No matches'));
    for (const it of filtered) {
      if (it.section && it.section !== section) { section = it.section; add(list, h('div.menu-section', section)); }
      const idx = sels.indexOf(it);
      const row = h('div.menu-item' + (idx === sel ? '.sel' : '') + (it.disabled ? '.disabled' : ''),
        { on: { mousemove: () => { if (idx >= 0 && sel !== idx) { sel = idx; draw(); } }, mousedown: (e) => { e.preventDefault(); if (idx >= 0) choose(it); } } },
        h('span.menu-check', it.checked ? icon('check') : null),
        h('div.menu-text', h('div.menu-label', it.label), it.desc ? h('div.menu-desc', it.desc) : null),
        it.meta ? h('span.menu-meta', it.meta) : null);
      add(list, row);
    }
    list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const filter = () => {
    const q = input?.value.trim() || '';
    filtered = q ? all.filter((it) => !it.onSelect || fuzzy(q, `${it.label} ${it.desc || ''} ${it.section || ''}`) >= 0) .filter((it) => it.onSelect) : all;
    const sels = selectable();
    sel = Math.max(0, sels.findIndex((x) => x.checked));
    if (q) sel = 0;
    draw();
  };
  const choose = (it) => { closeMenu(); it.onSelect(); };
  input?.addEventListener('input', filter);

  const onKey = (e) => {
    const sels = selectable();
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); return; }
    if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, sels.length - 1); draw(); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault(); e.stopPropagation(); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (sels[sel]) choose(sels[sel]); }
  };
  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('mousedown', onDown, true);
  open = { el, anchor, onKey, onDown, onClose: o.onClose };
  anchor.classList.add('open');
  add(document.body, el);

  const place = () => {
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const left = Math.max(8, Math.min(o.alignLeft ? r.left : r.right - w, window.innerWidth - w - 8));
    el.style.left = left + 'px';
    const below = r.top < 300 && window.innerHeight - r.bottom > r.top;
    if (below) { el.style.top = r.bottom + 6 + 'px'; el.style.bottom = ''; el.style.maxHeight = Math.max(200, window.innerHeight - r.bottom - 16) + 'px'; }
    else { el.style.bottom = window.innerHeight - r.top + 6 + 'px'; el.style.top = ''; el.style.maxHeight = Math.max(200, r.top - 16) + 'px'; }
  };

  const load = async () => {
    const res = o.items();
    if (res instanceof Promise) { all = Object.assign([], { loading: true }); filter(); place(); all = await res; if (open?.el !== el) return; }
    else all = res;
    filter();
    place();
  };
  load();
  place();
  (input || el).focus?.();
  return { refresh: load };
}

export function menuIsOpen() { return !!open; }

/**
 * Open a custom popover (built by the caller) with the same lifecycle as a menu: one at a time,
 * closes on outside click, and menuIsOpen()/closeMenu() see it. `onKey` gets keydown first.
 */
export function openPopover(anchor, el, { onKey, onClose, width, alignLeft } = {}) {
  const reopen = open?.anchor === anchor;
  closeMenu();
  if (reopen) return null;
  if (width) el.style.width = width + 'px';
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); return; } onKey?.(e); };
  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
  document.addEventListener('keydown', key, true);
  document.addEventListener('mousedown', onDown, true);
  open = { el, anchor, onKey: key, onDown, onClose };
  anchor.classList.add('open');
  add(document.body, el);
  const place = () => {
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    el.style.left = Math.max(8, Math.min(alignLeft ? r.left : r.right - w, window.innerWidth - w - 8)) + 'px';
    const below = r.top < 300 && window.innerHeight - r.bottom > r.top;
    if (below) { el.style.top = r.bottom + 6 + 'px'; el.style.bottom = ''; el.style.maxHeight = Math.max(240, window.innerHeight - r.bottom - 16) + 'px'; }
    else { el.style.bottom = window.innerHeight - r.top + 6 + 'px'; el.style.top = ''; el.style.maxHeight = Math.max(240, Math.min(560, r.top - 16)) + 'px'; }
  };
  place();
  return { place, close: closeMenu };
}
