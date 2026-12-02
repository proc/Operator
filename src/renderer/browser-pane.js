// The built-in browser pane: a toolbar and tab strip here, with the page itself drawn by the main
// process (a native view laid over `.bp-host`). In a browser (web access) there is no native view,
// so the page is shown as snapshots and clicks on it are sent back to the app.
import { h, add, icon, fill } from './util.js';
import { openMenu } from './menu.js';

const ICONS = {
  back: '<svg viewBox="0 0 16 16"><path d="M10 3L5 8l5 5"/></svg>',
  forward: '<svg viewBox="0 0 16 16"><path d="M6 3l5 5-5 5"/></svg>',
  reload: '<svg viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3"/></svg>',
  devtools: '<svg viewBox="0 0 16 16"><path d="M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3"/></svg>',
};
const svg = (name) => { const s = h('span.bp-ic'); s.innerHTML = ICONS[name]; return s; };

export function createBrowserPane({ api, root, app, toast, onToggle }) {
  const isWeb = !!api.isWeb;
  let st = { tabs: [], visible: false };
  let shown = false;
  let editing = false;

  const back = h('button.btn.btn-icon.bp-btn', { title: 'Back', on: { click: () => api.browser.history('back').then(apply) } }, svg('back'));
  const fwd = h('button.btn.btn-icon.bp-btn', { title: 'Forward', on: { click: () => api.browser.history('forward').then(apply) } }, svg('forward'));
  const reload = h('button.btn.btn-icon.bp-btn', { title: 'Reload', on: { click: () => api.browser.history(active()?.loading ? 'stop' : 'reload').then(apply) } }, svg('reload'));
  const url = h('input.bp-url', { placeholder: 'Search or enter an address', spellcheck: false, autocomplete: 'off' });
  const newTab = h('button.btn.btn-icon.bp-btn', { title: 'New tab', on: { click: () => api.browser.newTab().then((s) => { apply(s); url.focus(); }) } }, icon('plus'));
  const devtools = isWeb ? null : h('button.btn.btn-icon.bp-btn', { title: 'Developer tools for this page', on: { click: () => api.browser.devtools() } }, svg('devtools'));
  const close = h('button.btn.btn-icon.bp-btn', { title: 'Close browser (⌘⇧B)', on: { click: () => toggle(false) } }, icon('x'));
  const more = isWeb ? null : h('button.btn.btn-icon.bp-btn', { title: 'More', on: { click: () => openMenu(more, { width: 280, items: () => [
    { label: 'Import sign-in from your browser…', desc: 'For sites that won’t let you sign in here, like Google', onSelect: () => showImport() },
    { label: 'Clear browsing data…', desc: 'Sign out of every site in this browser', onSelect: () => showClear() },
  ] }) } }, icon('more'));
  const bar = h('div.bp-bar.drag', h('div.bp-nav.no-drag', back, fwd, reload), h('div.bp-url-wrap.no-drag', url), h('div.bp-nav.no-drag', newTab, more, devtools, close));
  const tabsEl = h('div.bp-tabs');
  const empty = h('div.bp-empty', icon('globe'), h('div', 'Type an address above, or ask Operator to open a page.'), h('div.bp-sub', 'Sign-ins here stay between launches and are kept apart from your own browser.'));
  const shot = isWeb ? h('img.bp-shot', { alt: '' }) : null;
  const host = h('div.bp-host', empty, shot);
  const progress = h('div.bp-progress');
  add(root, bar, progress, tabsEl, host);

  const active = () => st.tabs.find((t) => t.active);

  url.addEventListener('focus', () => { editing = true; url.select(); });
  url.addEventListener('blur', () => { editing = false; draw(); });
  url.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && url.value.trim()) { e.preventDefault(); api.browser.navigate(url.value.trim()).then(apply).catch((err) => toast(err.message, true)); url.blur(); }
    if (e.key === 'Escape') { url.value = active()?.url || ''; url.blur(); }
    e.stopPropagation();
  });

  function draw() {
    const t = active();
    back.disabled = !t?.canBack;
    fwd.disabled = !t?.canForward;
    reload.title = t?.loading ? 'Stop' : 'Reload';
    reload.classList.toggle('spinning', !!t?.loading);
    progress.classList.toggle('on', !!t?.loading);
    if (!editing) url.value = t && t.url !== 'about:blank' ? t.url : '';
    empty.style.display = t && t.url && t.url !== 'about:blank' ? 'none' : '';
    if (shot) shot.style.display = empty.style.display === 'none' ? '' : 'none';
    tabsEl.textContent = '';
    tabsEl.classList.toggle('hidden', st.tabs.length < 2);
    for (const tab of st.tabs) {
      add(tabsEl, h('div.bp-tab' + (tab.active ? '.active' : ''), { title: tab.url, on: { click: () => api.browser.select(tab.id).then(apply) } },
        h('span.bp-tab-title', tab.title && tab.title !== 'about:blank' ? tab.title : 'New tab'),
        h('button.bp-tab-x', { title: 'Close tab', on: { click: (e) => { e.stopPropagation(); api.browser.close(tab.id).then(apply); } } }, icon('x'))));
    }
    if (t?.emulated) host.dataset.emulated = `${t.emulated.width}×${t.emulated.height}`; else delete host.dataset.emulated;
  }

  function apply(s) {
    if (!s) return;
    st = { ...st, ...s };
    draw();
    if (s.open && !shown) toggle(true);
  }

  // ------------------------------------------------------------ where the native page goes
  let lastRect = '';
  function report() {
    if (!shown || isWeb) return;
    const r = host.getBoundingClientRect();
    const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
    const key = JSON.stringify(rect);
    if (key === lastRect) return;
    lastRect = key;
    api.browser.setRect(rect).catch(() => {});
  }
  new ResizeObserver(report).observe(host);
  window.addEventListener('resize', report);
  setInterval(report, 300); // the sidebar or inspector can move it without resizing it

  // The page is drawn above the HTML, so hide it while a dialog or menu would sit under it.
  let occluded = false;
  function checkOcclusion() {
    if (isWeb || !shown) return;
    const hr = host.getBoundingClientRect();
    const over = (el) => { const r = el.getBoundingClientRect(); return r.right > hr.left && r.left < hr.right && r.bottom > hr.top && r.top < hr.bottom; };
    const modal = document.querySelector('#modal-root')?.children.length > 0;
    // A side panel shown over the conversation in a narrow window can reach over the pane too.
    const menu = [...document.querySelectorAll('body > .menu, .menu.floating, .popover, .palette, .app.peek-inspector #inspector, .app.peek-sidebar #sidebar')].some(over);
    const now = modal || menu;
    if (now !== occluded) { occluded = now; api.browser.setOccluded(now).catch(() => {}); }
  }
  new MutationObserver(checkOcclusion).observe(document.body, { childList: true, subtree: false });
  new MutationObserver(checkOcclusion).observe(document.querySelector('#modal-root'), { childList: true });
  new MutationObserver(checkOcclusion).observe(app, { attributes: true, attributeFilter: ['class'] });

  // ------------------------------------------------------------ web access: snapshots
  let shotTimer = null, shotBusy = false;
  async function refreshShot() {
    if (!shown || shotBusy || document.hidden) return;
    shotBusy = true;
    try { const s = await api.browser.snapshot(); if (s?.dataUrl) shot.src = s.dataUrl; } catch {} finally { shotBusy = false; }
  }
  if (shot) {
    shot.addEventListener('click', (e) => {
      const r = shot.getBoundingClientRect();
      api.browser.clickAt((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height).then(() => setTimeout(refreshShot, 300)).catch((err) => toast(err.message, true));
    });
  }

  function toggle(on = !shown) {
    shown = on;
    app.classList.toggle('show-browser', on);
    document.documentElement.classList.toggle('browser-open', on);
    lastRect = '';
    if (on) { report(); checkOcclusion(); }
    api.browser.setVisible(on).catch(() => {});
    if (shot) { clearInterval(shotTimer); shotTimer = on ? setInterval(refreshShot, 1200) : null; if (on) refreshShot(); }
    onToggle?.(on);
  }

  // ------------------------------------------------------------ sign-ins from the user's own browser
  function dialog(title, content, foot) {
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(); } };
    const done = () => { document.removeEventListener('keydown', onKey, true); back.remove(); };
    const card = h('div.modal.bp-dialog', h('div.modal-head', h('h2', title), h('button.btn.btn-icon', { title: 'Close', on: { click: () => done() } }, icon('x'))), h('div.modal-content', content), h('div.modal-foot', foot(done)));
    const back = h('div.modal-backdrop', { on: { mousedown: (e) => { if (e.target === back) done(); } } }, card);
    document.addEventListener('keydown', onKey, true);
    add(document.querySelector('#modal-root'), back);
    return done;
  }

  const baseDomain = (host) => {
    const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
    if (parts.length <= 2 || /^\d+$/.test(parts.at(-1))) return parts.join('.');
    const two = parts.at(-1).length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go|gob|mil)$/.test(parts.at(-2));
    return parts.slice(two ? -3 : -2).join('.');
  };

  async function showImport() {
    let host = '';
    try { const u = new URL(active()?.url || ''); if (/^https?:/.test(u.protocol)) host = u.hostname; } catch {}
    const sources = await api.browser.importSources().catch((e) => { toast(e.message, true); return null; });
    if (!sources) return;
    const isMac = navigator.platform.startsWith('Mac');
    const site = h('input.input', { value: baseDomain(host) || '', placeholder: 'google.com', spellcheck: false });
    const from = h('select.select', sources.map((x) => h('option', { value: x.id }, x.blocked ? `${x.name} (can’t read its folder)` : x.profile && x.profile !== 'Default' ? `${x.name} — ${x.profile}` : x.name)));
    const status = h('div.bp-import-status');
    const content = sources.length ? [
      h('p', 'Copies one site’s sign-in (its cookies) from a browser you already use, so you don’t have to sign in here. Some sites, like Google, don’t allow signing in inside apps at all.'),
      h('label.field', h('span.field-label', 'From'), from),
      h('label.field', h('span.field-label', 'Site'), site, h('div.help', 'Includes its subdomains: google.com covers mail.google.com and accounts.google.com.')),
      isMac ? h('p.bp-note', 'For Chrome, Brave, Edge, Arc and Vivaldi, macOS will ask whether Operator may use the browser’s “Safe Storage” key in your Keychain. Choose ', h('b', 'Allow'), ' (not Always Allow) to import once.') : null,
      h('p.bp-note', 'Only cookies for this site are read. Anyone who can use Operator’s browser, including over web access, is signed in as you on it.'),
      status,
    ] : [h('p', 'No supported browser with a profile was found on this computer. Operator can import from Chrome, Brave, Edge, Arc, Vivaldi, Chromium and Firefox (not Safari). Or sign in on the page itself, for sites that allow it.')];
    dialog('Import sign-in from your browser', content, (done) => {
      if (!sources.length) return [h('button.btn', { on: { click: done } }, 'Close')];
      const go = h('button.btn.btn-primary', { on: { click: async () => {
        const domain = site.value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        if (!domain) { site.focus(); return; }
        go.disabled = true;
        fill(status, h('span.spinner'), isMac && !from.value.startsWith('firefox') ? 'Waiting for the Keychain… (check for a macOS prompt)' : 'Importing…');
        status.className = 'bp-import-status';
        try {
          const r = await api.browser.importCookies(from.value, domain);
          if (!r.found) { fill(status, `No ${r.domain} cookies in ${r.source}. Sign in to ${r.domain} there first, then import again.`); status.classList.add('warn'); go.disabled = false; return; }
          done();
          toast(`Imported ${r.imported} cookie${r.imported === 1 ? '' : 's'} for ${r.domain} from ${r.source}${r.skipped + r.failed ? ` (${r.skipped + r.failed} couldn’t be copied)` : ''}`);
          if (!active() || active().url === 'about:blank') api.browser.navigate(r.domain === 'google.com' ? 'https://mail.google.com' : 'https://' + r.domain).then(apply).catch(() => {});
        } catch (e) { fill(status, e.message); status.classList.add('warn'); go.disabled = false; }
      } } }, 'Import');
      return [h('button.btn', { on: { click: done } }, 'Cancel'), go];
    });
    site.focus();
  }

  function showClear() {
    dialog('Clear browsing data', h('p', 'Signs you out of every site in Operator’s browser and deletes its cookies, storage and cache. Your own browser isn’t affected.'), (done) => [
      h('button.btn', { on: { click: done } }, 'Cancel'),
      h('button.btn.btn-danger', { on: { click: async () => { done(); await api.browser.clearData().catch((e) => toast(e.message, true)); toast('Cleared Operator’s browsing data'); } } }, 'Clear data'),
    ]);
  }

  api.on('browser', apply);
  api.browser.state().then(apply).catch(() => {});

  return { toggle, get shown() { return shown; }, refresh: report };
}
