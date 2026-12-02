'use strict';
// The built-in browser: real web pages in WebContentsViews docked into the main window, with their
// own saved session (sign-ins stay, apart from the rest of the app), driven through the Chrome
// DevTools Protocol so the agent can read, click and type like a person would.

const { WebContentsView, session: electronSession, nativeImage } = require('electron');
const { normalizeUrl, originOf, formatAXTree, parseKey, PRESETS } = require('./browser-core');

const PARTITION = 'persist:operator-browser';
const MAX_SHOT_W = 1280;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Key names Electron's sendInputEvent uses where they differ from DOM key names.
const ACCEL = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', ' ': 'Space', Enter: 'Return' };
const modList = (bits) => [bits & 1 && 'alt', bits & 2 && 'control', bits & 4 && 'meta', bits & 8 && 'shift'].filter(Boolean);
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

class BrowserController {
  /**
   * @param o.getWindow  () => BrowserWindow | null
   * @param o.onState    (state) => void   tabs changed (for the pane's toolbar)
   * @param o.onUse      () => void        the agent is about to use the browser (open the pane)
   */
  constructor({ getWindow, onState = () => {}, onUse = () => {}, partition = PARTITION }) {
    this.getWindow = getWindow;
    this.onState = onState;
    this.onUse = onUse;
    this.partition = partition;
    this.tabs = new Map();
    this.order = [];
    this.active = null;
    this.seq = 0;
    this.visible = false;
    this.occluded = false;
    this.rect = null; // where the pane's page area is, in window DIPs
    this.ses = null;
  }

  // ---------------------------------------------------------------- session & tabs

  session() {
    if (this.ses) return this.ses;
    const ses = electronSession.fromPartition(this.partition);
    ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|operator)\/\S+/gi, ''));
    // Sites get no camera, microphone, location, notifications or similar.
    ses.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'fullscreen' || perm === 'clipboard-sanitized-write'));
    ses.setPermissionCheckHandler((_wc, perm) => perm === 'fullscreen' || perm === 'clipboard-sanitized-write');
    ses.on('will-download', (e, item, wc) => {
      e.preventDefault();
      const tab = [...this.tabs.values()].find((t) => t.wc === wc);
      tab?.logs.push({ ts: Date.now(), level: 'warning', text: `Download blocked: ${item.getFilename()} (${item.getURL()}). The browser doesn't download files.` });
    });
    this.ses = ses;
    return ses;
  }

  state() {
    return {
      visible: this.visible,
      tabs: this.order.map((id) => {
        const t = this.tabs.get(id);
        const url = t.wc.isDestroyed() ? '' : t.wc.getURL();
        return {
          id, url, title: t.wc.isDestroyed() ? '' : t.wc.getTitle() || url, loading: !t.wc.isDestroyed() && t.wc.isLoading(),
          active: id === this.active, canBack: !t.wc.isDestroyed() && t.wc.navigationHistory.canGoBack(), canForward: !t.wc.isDestroyed() && t.wc.navigationHistory.canGoForward(),
          emulated: t.emulated || null,
        };
      }),
    };
  }
  changed() { clearTimeout(this.stateTimer); this.stateTimer = setTimeout(() => this.onState(this.state()), 30); }

  async newTab(url = 'about:blank') {
    const win = this.getWindow();
    if (!win || win.isDestroyed()) throw new Error('The Operator window is closed.');
    const view = new WebContentsView({ webPreferences: { session: this.session(), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    view.setBackgroundColor('#ffffff');
    const id = 't' + ++this.seq;
    const wc = view.webContents;
    const tab = { id, view, wc, refs: { byNode: new Map(), byRef: new Map(), n: 0 }, logs: [], net: new Map(), shotScale: 1, emulated: null };
    this.tabs.set(id, tab);
    this.order.push(id);
    win.contentView.addChildView(view);
    view.setBounds(this.bounds());
    view.setVisible(false);

    wc.setWindowOpenHandler(({ url: u }) => {
      const ok = normalizeUrl(u);
      if (typeof ok === 'string') this.newTab(ok).then((t) => this.select(t.id)).catch(() => {});
      return { action: 'deny' };
    });
    const guard = (e, u) => { if (!/^(https?:|about:blank|data:|blob:)/.test(u)) e.preventDefault(); };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.on('did-navigate', () => { this.resetRefs(tab); tab.net.clear(); this.changed(); });
    for (const ev of ['page-title-updated', 'did-start-loading', 'did-stop-loading', 'did-navigate-in-page']) wc.on(ev, () => this.changed());
    wc.on('render-process-gone', (_e, d) => tab.logs.push({ ts: Date.now(), level: 'error', text: `The page crashed (${d.reason}).` }));
    wc.on('destroyed', () => this.dropTab(id));

    // DevTools commands only answer once the tab has a page, so start it on a blank one.
    await wc.loadURL('about:blank').catch(() => {});
    const dbg = wc.debugger;
    dbg.attach('1.3');
    tab.dbg = dbg;
    dbg.on('message', (_e, method, p) => this.onCdp(tab, method, p));
    dbg.on('detach', () => { tab.dbg = null; });
    // Some of these can be slow to answer on a hidden view; they take effect either way.
    await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable', 'DOM.enable', 'Accessibility.enable']
      .map((m) => Promise.race([dbg.sendCommand(m).catch(() => {}), sleep(1500)])));
    if (!this.active) this.select(id);
    this.changed();
    if (url && url !== 'about:blank') await this.load(tab, url);
    return tab;
  }

  dropTab(id) {
    if (!this.tabs.has(id)) return;
    const t = this.tabs.get(id);
    this.tabs.delete(id);
    this.order = this.order.filter((x) => x !== id);
    try { this.getWindow()?.contentView.removeChildView(t.view); } catch {}
    if (this.active === id) { this.active = null; if (this.order.length) this.select(this.order.at(-1)); }
    this.changed();
  }

  closeTab(id) {
    const t = this.tabs.get(id);
    if (!t) throw new Error(`No tab "${id}".`);
    try { t.dbg?.detach(); } catch {}
    this.dropTab(id);
    if (!t.wc.isDestroyed()) t.wc.close();
  }

  select(id) {
    if (!this.tabs.has(id)) throw new Error(`No tab "${id}". Tabs: ${this.order.join(', ') || 'none'}.`);
    this.active = id;
    this.layout();
    this.changed();
    return this.tabs.get(id);
  }

  /** The active tab, opening one if there is none. */
  async tab(id) {
    if (id) { const t = this.tabs.get(id); if (!t) throw new Error(`No tab "${id}". Tabs: ${this.order.join(', ') || 'none'}.`); return t; }
    return this.tabs.get(this.active) || this.newTab();
  }

  // ---------------------------------------------------------------- the pane

  bounds() {
    const r = this.rect;
    if (r && r.width > 0 && r.height > 0) return r;
    const b = this.getWindow()?.getContentBounds();
    return { x: 0, y: 0, width: Math.max(800, Math.round((b?.width || 1200) * 0.5)), height: Math.max(600, (b?.height || 800) - 40) };
  }

  setRect(rect, zoom = 1) {
    this.rect = rect && rect.width > 0 ? { x: Math.round(rect.x * zoom), y: Math.round(rect.y * zoom), width: Math.round(rect.width * zoom), height: Math.round(rect.height * zoom) } : null;
    this.layout();
  }
  setVisible(v) { this.visible = !!v; this.layout(); this.changed(); }
  setOccluded(v) { this.occluded = !!v; this.layout(); }

  layout() {
    const b = this.bounds();
    for (const [id, t] of this.tabs) {
      if (t.wc.isDestroyed()) continue;
      t.view.setBounds(b);
      t.view.setVisible(id === this.active && this.visible && !this.occluded && !!this.rect);
    }
  }

  // ---------------------------------------------------------------- CDP plumbing

  async cdp(tab, method, params = {}) {
    if (!tab.dbg) throw new Error('Lost the connection to this tab (DevTools may have been opened on it). Close the tab and open a new one.');
    let timer;
    const t0 = Date.now();
    try {
      return await Promise.race([
        tab.dbg.sendCommand(method, params),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`The page didn't respond to ${method} within 15 seconds. It may be busy or stuck: try browser_navigate with "reload".`)), 15000); }),
      ]);
    } finally { clearTimeout(timer); if (process.env.OPERATOR_BROWSER_DEBUG) console.log('cdp', method, Date.now() - t0 + 'ms'); }
  }

  onCdp(tab, method, p) {
    const log = (entry) => { tab.logs.push({ ts: Date.now(), ...entry }); if (tab.logs.length > 400) tab.logs.splice(0, tab.logs.length - 400); };
    if (method === 'Runtime.consoleAPICalled') {
      const text = (p.args || []).map((a) => a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description || a.type).join(' ');
      log({ level: { warning: 'warning', error: 'error', assert: 'error', debug: 'debug' }[p.type] || (p.type === 'info' ? 'info' : 'log'), text, source: p.stackTrace?.callFrames?.[0]?.url });
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      log({ level: 'error', text: d.exception?.description || d.text || 'Uncaught exception', source: d.url });
    } else if (method === 'Log.entryAdded') {
      log({ level: p.entry.level === 'verbose' ? 'debug' : p.entry.level, text: p.entry.text, source: p.entry.url });
    } else if (method === 'Network.requestWillBeSent') {
      tab.net.set(p.requestId, { id: p.requestId, method: p.request.method, url: p.request.url, type: p.type, ts: Date.now() });
      if (tab.net.size > 400) tab.net.delete(tab.net.keys().next().value);
    } else if (method === 'Network.responseReceived') {
      const r = tab.net.get(p.requestId);
      if (r) { r.status = p.response.status; r.mime = p.response.mimeType; }
    } else if (method === 'Network.loadingFinished') {
      const r = tab.net.get(p.requestId);
      if (r) r.done = true;
    } else if (method === 'Network.loadingFailed') {
      const r = tab.net.get(p.requestId);
      if (r) { r.failed = p.errorText; r.done = true; }
    }
  }

  resetRefs(tab) { tab.refs = { byNode: new Map(), byRef: new Map(), n: 0 }; }
  refFor(tab, nodeId) {
    let r = tab.refs.byNode.get(nodeId);
    if (!r) { r = `ref_${++tab.refs.n}`; tab.refs.byNode.set(nodeId, r); tab.refs.byRef.set(r, nodeId); }
    return r;
  }
  nodeOf(tab, ref) {
    const id = tab.refs.byRef.get(String(ref).trim());
    if (id == null) throw new Error(`Unknown ref "${ref}". Refs come from browser_read_page or browser_find on the current page; read the page again.`);
    return id;
  }

  async evaluate(tab, expression) {
    const r = await this.cdp(tab, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  async viewport(tab) { return this.evaluate(tab, '({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, sx: scrollX, sy: scrollY })'); }

  /** Wait for a navigation the last action may have started (a click on a link, Enter in a form). */
  async settle(tab, { min = 150, max = 8000 } = {}) {
    await sleep(min);
    const end = Date.now() + max;
    while (!tab.wc.isDestroyed() && tab.wc.isLoading() && Date.now() < end) await sleep(100);
  }

  async load(tab, url) {
    this.resetRefs(tab);
    const p = tab.wc.loadURL(url).catch((e) => { if (!/ERR_ABORTED|\(-3\)/.test(e.message)) throw e; });
    let timer;
    await Promise.race([p, new Promise((r) => { timer = setTimeout(r, 20000); })]).finally(() => clearTimeout(timer));
    await this.settle(tab, { min: 250, max: 4000 });
  }

  // ---------------------------------------------------------------- actions (used by the tools)

  /**
   * The agent is about to use the browser: open the pane first. Pages only take input while
   * they are on screen, so wait (briefly) for the pane to show up.
   */
  async use() {
    if (this.visible && this.rect) return;
    this.onUse();
    const end = Date.now() + 1500;
    while (!(this.visible && this.rect) && Date.now() < end) await sleep(40);
  }

  async navigate(target, tabId) {
    await this.use();
    const tab = await this.tab(tabId);
    const h = tab.wc.navigationHistory;
    if (target === 'back') { if (!h.canGoBack()) throw new Error('There is no earlier page in this tab.'); h.goBack(); await this.settle(tab, { min: 300 }); }
    else if (target === 'forward') { if (!h.canGoForward()) throw new Error('There is no later page in this tab.'); h.goForward(); await this.settle(tab, { min: 300 }); }
    else if (target === 'reload') { tab.wc.reload(); await this.settle(tab, { min: 300 }); }
    else {
      const url = normalizeUrl(target);
      if (url instanceof Error) throw url;
      await this.load(tab, url);
    }
    return this.pageInfo(tab);
  }

  pageInfo(tab) { return { tab: tab.id, url: tab.wc.getURL(), title: tab.wc.getTitle() }; }
  currentOrigin(tabId) {
    const t = tabId ? this.tabs.get(tabId) : this.tabs.get(this.active);
    return t && !t.wc.isDestroyed() ? originOf(t.wc.getURL()) : null;
  }

  async screenshot(tabId) {
    await this.use();
    const tab = await this.tab(tabId);
    const vp = await this.viewport(tab);
    const shot = await this.cdp(tab, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    let img = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
    // Screenshot pixels = CSS pixels (what clicks use), at most MAX_SHOT_W wide.
    const w = Math.min(vp.w, MAX_SHOT_W);
    if (img.getSize().width !== w) img = img.resize({ width: w, quality: 'good' });
    tab.shotScale = w / vp.w;
    return { ...this.pageInfo(tab), width: img.getSize().width, height: img.getSize().height, dataUrl: 'data:image/jpeg;base64,' + img.toJPEG(72).toString('base64'), scale: tab.shotScale };
  }

  async readPage({ interactive = false, maxChars = 30000, tabId } = {}) {
    await this.use();
    const tab = await this.tab(tabId);
    const { nodes } = await this.cdp(tab, 'Accessibility.getFullAXTree', {});
    const r = formatAXTree(nodes, (n) => this.refFor(tab, n), { interactive, maxChars });
    return { ...this.pageInfo(tab), ...r };
  }

  async find(query, tabId) {
    const all = await this.readPage({ maxChars: 400000, tabId });
    const q = String(query).toLowerCase();
    const hits = all.text.split('\n').map((l) => l.trim()).filter((l) => l.toLowerCase().includes(q) && /\[ref_\d+\]$/.test(l));
    return { ...all, hits: hits.slice(0, 20), more: Math.max(0, hits.length - 20) };
  }

  /** Run `fn` (a function source, `this` = the element) on the element behind a ref. */
  async onElement(tab, ref, fn, args = []) {
    const backendNodeId = this.nodeOf(tab, ref);
    let objectId;
    try { ({ object: { objectId } } = await this.cdp(tab, 'DOM.resolveNode', { backendNodeId })); } catch { throw new Error(`${ref} is no longer on the page. Read the page again.`); }
    const r = await this.cdp(tab, 'Runtime.callFunctionOn', { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  /** Centre of an element, in CSS pixels of the viewport (scrolled into view first). */
  async pointOf(tab, ref) {
    const r = await this.onElement(tab, ref, `function () {
      const el = this.nodeType === 1 ? this : this.parentElement;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, pw: el.tagName === 'INPUT' && el.type === 'password' };
    }`);
    if (!r || (!r.w && !r.h)) throw new Error(`${ref} has no visible box (it may be hidden). Read the page again or try another element.`);
    return r;
  }

  // Input goes through Electron's sendInputEvent: real (trusted) events that don't wait for the
  // page to paint, so they work the same when the pane is hidden.
  mouse(tab, type, pt, extra = {}) {
    tab.wc.sendInputEvent({ type, x: Math.round(pt.x), y: Math.round(pt.y), ...extra });
  }

  async click({ ref, x, y, button = 'left', clicks = 1, modifiers = '', tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    let pt;
    if (ref) pt = await this.pointOf(tab, ref);
    else if (Number.isFinite(x) && Number.isFinite(y)) pt = { x: x / (tab.shotScale || 1), y: y / (tab.shotScale || 1) };
    else throw new Error('Give a ref (from browser_read_page / browser_find) or x and y from the latest screenshot.');
    const mods = modifiers ? modList(parseKey(modifiers + '+a').modifiers) : [];
    this.mouse(tab, 'mouseMove', pt, { modifiers: mods });
    for (let i = 1; i <= clicks; i++) {
      this.mouse(tab, 'mouseDown', pt, { button, clickCount: i, modifiers: mods });
      this.mouse(tab, 'mouseUp', pt, { button, clickCount: i, modifiers: mods });
    }
    await this.settle(tab);
    return { ...this.pageInfo(tab), x: Math.round(pt.x), y: Math.round(pt.y) };
  }

  async hover({ ref, x, y, tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    const pt = ref ? await this.pointOf(tab, ref) : { x: x / (tab.shotScale || 1), y: y / (tab.shotScale || 1) };
    this.mouse(tab, 'mouseMove', pt);
    await sleep(150);
    return this.pageInfo(tab);
  }

  async focusedIsPassword(tab) {
    return this.evaluate(tab, `(() => { let e = document.activeElement; while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement; return !!e && e.tagName === 'INPUT' && e.type === 'password'; })()`);
  }

  async type({ text, ref, tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    const refusal = 'That is a password field. Operator never types passwords: ask the user to type it themselves in the browser pane.';
    if (ref) {
      const pt = await this.pointOf(tab, ref);
      if (pt.pw) throw new Error(refusal);
      await this.click({ ref, tabId: tab.id });
      // A click can miss focusing the field (an overlay in the way, the pane not on screen yet, a
      // window that isn't active): then focus it directly, so the text never goes somewhere else.
      await this.onElement(tab, ref, `function () {
        const el = this.nodeType === 1 ? this : this.parentElement;
        let a = document.activeElement;
        while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
        if (a !== el && !el.contains(a)) el.focus({ preventScroll: true });
      }`);
    }
    if (await this.focusedIsPassword(tab)) throw new Error(refusal);
    await this.cdp(tab, 'Input.insertText', { text: String(text) });
    await sleep(50);
    // Input.insertText can be dropped while the pane is still coming on screen or the window
    // isn't active: if the field didn't get the text, focus it and insert it from inside the page.
    if (ref && text) {
      await this.onElement(tab, ref, `function (text) {
        const el = this.nodeType === 1 ? this : this.parentElement;
        if (!('value' in el) && !el.isContentEditable) return;
        const now = 'value' in el ? el.value : el.textContent;
        if (now.includes(text)) return;
        el.focus({ preventScroll: true });
        if (!document.execCommand('insertText', false, text) && 'value' in el) {
          el.value += text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }`, [String(text)]);
    }
    return this.pageInfo(tab);
  }

  async key({ keys, repeat = 1, tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    const parsed = String(keys).trim().split(/\s+/).filter(Boolean).map((c) => parseKey(c));
    for (let n = 0; n < Math.min(Math.max(1, repeat | 0), 100); n++) {
      for (const k of parsed) {
        // Editing shortcuts belong to the app menu, which the page never sees: run them directly.
        const cmd = k.commands[0];
        if (cmd && typeof tab.wc[cmd] === 'function') { tab.wc[cmd](); continue; }
        const keyCode = ACCEL[k.key] || k.key;
        const modifiers = modList(k.modifiers);
        tab.wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
        if (k.text) tab.wc.sendInputEvent({ type: 'char', keyCode: k.text === '\r' ? '\r' : k.text, modifiers });
        tab.wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      }
    }
    await this.settle(tab);
    return this.pageInfo(tab);
  }

  async scroll({ direction = 'down', amount = 3, ref, x, y, tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    if (ref && !direction) { await this.pointOf(tab, ref); return this.pageInfo(tab); }
    const vp = await this.viewport(tab);
    const pt = ref ? await this.pointOf(tab, ref) : Number.isFinite(x) ? { x: x / tab.shotScale, y: y / tab.shotScale } : { x: vp.w / 2, y: vp.h / 2 };
    const d = Math.min(Math.max(1, amount), 20) * 100;
    // Wheel deltas point the way the content moves: negative scrolls down / right.
    const delta = { up: [0, d], down: [0, -d], left: [d, 0], right: [-d, 0] }[direction];
    if (!delta) throw new Error('direction must be up, down, left or right.');
    this.mouse(tab, 'mouseWheel', pt, { deltaX: delta[0], deltaY: delta[1], canScroll: true });
    await sleep(300);
    const after = await this.viewport(tab);
    return { ...this.pageInfo(tab), scrollX: Math.round(after.sx), scrollY: Math.round(after.sy), moved: after.sx !== vp.sx || after.sy !== vp.sy };
  }

  async formInput({ ref, value, tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    const backendNodeId = this.nodeOf(tab, ref);
    let objectId;
    try { ({ object: { objectId } } = await this.cdp(tab, 'DOM.resolveNode', { backendNodeId })); } catch { throw new Error(`${ref} is no longer on the page. Read the page again.`); }
    const r = await this.cdp(tab, 'Runtime.callFunctionOn', {
      objectId, returnByValue: true, arguments: [{ value }],
      functionDeclaration: `function (v) {
        const el = this;
        if (el.tagName === 'INPUT' && el.type === 'password') return { error: 'password' };
        const fire = () => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
        if (el.tagName === 'SELECT') {
          const opts = [...el.options];
          const want = Array.isArray(v) ? v.map(String) : [String(v)];
          const pick = opts.filter((o) => want.includes(o.value) || want.includes(o.text.trim()));
          if (!pick.length) return { error: 'No option ' + JSON.stringify(v) + '. Options: ' + opts.map((o) => o.text.trim()).join(', ') };
          for (const o of opts) o.selected = pick.includes(o);
          fire(); return { value: pick.map((o) => o.text.trim()).join(', ') };
        }
        if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
          const want = v === true || v === 'true' || v === 'on' || v === 1 || v === 'checked';
          if (el.checked !== want) el.click();
          return { value: el.checked ? 'checked' : 'unchecked' };
        }
        if (el.isContentEditable) { el.focus(); el.textContent = String(v); el.dispatchEvent(new InputEvent('input', { bubbles: true })); return { value: el.textContent.slice(0, 200) }; }
        if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
          el.focus();
          const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
          set ? set.call(el, String(v)) : (el.value = String(v));
          fire(); return { value: String(el.value).slice(0, 200) };
        }
        return { error: 'Not a form field (' + el.tagName.toLowerCase() + '). Use browser_click or browser_type instead.' };
      }`,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    const v = r.result.value || {};
    if (v.error === 'password') throw new Error('That is a password field. Operator never types passwords: ask the user to type it themselves in the browser pane.');
    if (v.error) throw new Error(v.error);
    await sleep(50);
    return { ...this.pageInfo(tab), value: v.value };
  }

  async pageText({ maxChars = 50000, tabId } = {}) {
    await this.use();
    const tab = await this.tab(tabId);
    const r = await this.evaluate(tab, `(() => {
      const main = document.querySelector('main, article, [role=main]');
      const el = main && main.innerText.trim().length > 200 ? main : document.body;
      return { text: el ? el.innerText : '' };
    })()`);
    const text = String(r.text || '').replace(/\n{3,}/g, '\n\n').trim();
    return { ...this.pageInfo(tab), text: text.length > maxChars ? text.slice(0, maxChars) + `\n…[${text.length - maxChars} more characters]` : text };
  }

  async javascript({ code, tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    const r = await this.cdp(tab, 'Runtime.evaluate', { expression: String(code), returnByValue: true, awaitPromise: true, replMode: true, userGesture: true, timeout: 30000 });
    if (r.exceptionDetails) return { ...this.pageInfo(tab), error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
    const v = r.result;
    let out = v.type === 'undefined' ? 'undefined' : v.value !== undefined ? (typeof v.value === 'string' ? v.value : JSON.stringify(v.value, null, 2)) : v.description || v.type;
    if (out && out.length > 30000) out = out.slice(0, 30000) + '\n…[truncated]';
    return { ...this.pageInfo(tab), result: out };
  }

  async logs({ kind = 'console', onlyErrors = false, pattern, limit = 50, requestId, tabId } = {}) {
    const tab = await this.tab(tabId);
    if (requestId) {
      const req = tab.net.get(requestId);
      // The body can only be read once loading has finished: give a request still in flight a moment.
      for (const end = Date.now() + 5000; req && !req.done && Date.now() < end;) await sleep(50);
      const body = await this.cdp(tab, 'Network.getResponseBody', { requestId }).catch((e) => { throw new Error(`No body for ${requestId}: ${e.message}`); });
      const text = body.base64Encoded ? `(binary, ${Math.round(body.body.length * 0.75)} bytes)` : body.body;
      return { ...this.pageInfo(tab), request: req, body: text.length > 30000 ? text.slice(0, 30000) + '\n…[truncated]' : text };
    }
    const re = pattern ? new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
    const n = Math.min(Math.max(1, limit), 200);
    if (kind === 'network') {
      let list = [...tab.net.values()];
      if (onlyErrors) list = list.filter((r) => r.failed || r.status >= 400);
      if (re) list = list.filter((r) => re.test(r.url));
      return { ...this.pageInfo(tab), total: list.length, entries: list.slice(-n) };
    }
    let list = tab.logs;
    if (onlyErrors) list = list.filter((l) => l.level === 'error');
    if (re) list = list.filter((l) => re.test(l.text));
    return { ...this.pageInfo(tab), total: list.length, entries: list.slice(-n) };
  }

  async emulate({ preset, width, height, colorScheme, tabId }) {
    await this.use();
    const tab = await this.tab(tabId);
    if (preset || width) {
      const p = preset ? PRESETS[preset] : { width, height, mobile: width < 768 };
      if (preset && !(preset in PRESETS)) throw new Error('preset must be mobile, tablet or desktop.');
      if (p === null) {
        await this.cdp(tab, 'Emulation.clearDeviceMetricsOverride');
        await this.cdp(tab, 'Emulation.setTouchEmulationEnabled', { enabled: false });
        await this.cdp(tab, 'Network.setUserAgentOverride', { userAgent: this.session().getUserAgent() });
        tab.emulated = null;
      } else {
        if (!(p.width > 0 && p.height > 0)) throw new Error('Give both width and height, or a preset.');
        await this.cdp(tab, 'Emulation.setDeviceMetricsOverride', { width: p.width, height: p.height, deviceScaleFactor: 0, mobile: !!p.mobile });
        await this.cdp(tab, 'Emulation.setTouchEmulationEnabled', { enabled: !!p.mobile, maxTouchPoints: p.mobile ? 5 : 1 });
        await this.cdp(tab, 'Network.setUserAgentOverride', { userAgent: p.mobile ? MOBILE_UA : this.session().getUserAgent() });
        tab.emulated = { width: p.width, height: p.height, mobile: !!p.mobile };
      }
    }
    if (colorScheme) {
      if (!['light', 'dark'].includes(colorScheme)) throw new Error('color_scheme must be light or dark.');
      await this.cdp(tab, 'Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: colorScheme }] });
      tab.colorScheme = colorScheme;
    }
    this.changed();
    return { ...this.pageInfo(tab), emulated: tab.emulated, colorScheme: tab.colorScheme || null, note: (preset || width) ? 'Reload the page if it only checks the device when it loads.' : undefined };
  }

  listTabs() { return this.state().tabs; }

  // ---------------------------------------------------------------- web access (no native pane in a browser)

  async snapshot() {
    const tab = this.tabs.get(this.active);
    if (!tab || tab.wc.isDestroyed()) return null;
    const vp = await this.viewport(tab).catch(() => null);
    const shot = await this.cdp(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 60 }).catch(() => null);
    if (!shot || !vp) return null;
    let img = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
    if (img.getSize().width > MAX_SHOT_W) img = img.resize({ width: MAX_SHOT_W });
    return { ...this.pageInfo(tab), width: vp.w, height: vp.h, dataUrl: 'data:image/jpeg;base64,' + img.toJPEG(60).toString('base64') };
  }

  /** A click from a web viewer, at a fraction (0–1) of the page's width and height. */
  async clickAt(fx, fy) {
    const tab = this.tabs.get(this.active);
    if (!tab) return null;
    const vp = await this.viewport(tab);
    const x = Math.max(0, Math.min(1, fx)) * vp.w, y = Math.max(0, Math.min(1, fy)) * vp.h;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await this.cdp(tab, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    return this.pageInfo(tab);
  }

  destroy() {
    for (const id of [...this.order]) { try { this.closeTab(id); } catch {} }
  }
}

module.exports = { BrowserController, PARTITION };
