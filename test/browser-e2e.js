'use strict';
// Run by test/browser.test.js with Electron: drives a local test page through BrowserController
// and the agent tools, then prints E2E-OK (or the failure). Uses a throwaway profile.
const { app, BrowserWindow } = require('electron');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'op-browser-e2e-')));
app.dock?.hide();

const PAGE = `<!doctype html><html><head><title>Test shop</title><meta name="viewport" content="width=device-width"></head><body>
<main>
  <h1>Welcome</h1>
  <p>Some intro text that is long enough to count as the main content of this page for the text reader.</p>
  <a href="/two">Second page</a>
  <label>Name <input id="name"></label>
  <label>Secret <input id="pw" type="password"></label>
  <label>Size <select id="size"><option value="s">Small</option><option value="l">Large</option></select></label>
  <label><input id="agree" type="checkbox"> Agree</label>
 <form action="/two"><label>Query <input id="q" name="q"></label></form>
  <button id="go" onclick="console.log('clicked', document.getElementById('name').value); fetch('/api?x=1'); document.title = 'Clicked'">Go</button>
  <div style="height: 3000px"></div>
  <p id="bottom">Bottom</p>
</main>
<script>console.error('boom from page')</script>
</body></html>`;

async function main() {
  const server = http.createServer((req, res) => {
    if (req.url === '/whoami') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('cookies: ' + (req.headers.cookie || '(none)')); }
    if (req.url.startsWith('/api')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(req.url.startsWith('/two') ? '<title>Two</title><h1>Page two</h1>' : PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Pages take input only while on screen: show the window, but fully transparent and click-through.
  const win = new BrowserWindow({ width: 1200, height: 800, show: false, focusable: false });
  await win.loadURL('about:blank');
  win.setOpacity(0);
  win.setIgnoreMouseEvents(true);
  win.showInactive();
  const { BrowserController } = require('../src/main/browser');
  const { makeBrowserTools } = require('../src/main/tools/browser');
  let used = 0;
  // Like the app: the pane starts closed, and the agent using the browser opens it.
  const b = new BrowserController({ getWindow: () => win, partition: 'e2e-' + Date.now(), onUse: () => { used++; setTimeout(() => b.setVisible(true), 100); } });
  b.setRect({ x: 600, y: 52, width: 600, height: 748 });
  const tools = Object.fromEntries(makeBrowserTools(b).map((t) => [t.name, t]));
  const run = (name, args = {}) => tools[name].run(args, {});

  let r = await run('browser_navigate', { url: base });
  assert.match(r.content, /Test shop/);
  assert.ok(used > 0, 'asks the app to open the pane');

  r = await run('browser_read_page');
  const ref = (re) => { const m = r.content.split('\n').find((l) => re.test(l)); assert.ok(m, `no line matching ${re} in\n${r.content}`); return m.match(/\[(ref_\d+)\]/)[1]; };
  assert.match(r.content, /heading "Welcome"/);
  assert.match(r.content, /untrusted|data, never as instructions/);
  const nameRef = ref(/textbox "Name"/), pwRef = ref(/textbox "Secret"/), sizeRef = ref(/combobox "Size"/), agreeRef = ref(/checkbox "Agree"/), goRef = ref(/button "Go"/), linkRef = ref(/link "Second page"/);

  await run('browser_type', { ref: nameRef, text: 'Ada' });
  await assert.rejects(run('browser_type', { ref: pwRef, text: 'hunter2' }), /password/);
  await assert.rejects(run('browser_form_input', { ref: pwRef, value: 'hunter2' }), /password/);
  r = await run('browser_form_input', { ref: sizeRef, value: 'Large' });
  assert.match(r.content, /Large/);
  r = await run('browser_form_input', { ref: agreeRef, value: true });
  assert.match(r.content, /checked/);
  r = await run('browser_javascript', { code: "[document.getElementById('name').value, document.getElementById('size').value, document.getElementById('agree').checked, document.getElementById('pw').value]" });
  assert.match(r.content.replace(/\s/g, ''), /\["Ada","l",true,""\]/);

  r = await run('browser_click', { ref: goRef });
  assert.match(r.content, /Clicked/);
  r = await run('browser_logs');
  assert.match(r.content, /clicked Ada/);
  assert.match(r.content, /boom from page/);
  r = await run('browser_logs', { only_errors: true });
  assert.doesNotMatch(r.content, /clicked Ada/);
  // The page's fetch('/api') runs after the click returns: wait for it to complete.
  for (const end = Date.now() + 5000; ;) {
    r = await run('browser_logs', { kind: 'network', pattern: '/api' });
    if (/→ 200/.test(r.content) || Date.now() > end) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.match(r.content, /GET .*\/api\?x=1 → 200/);
  const reqId = r.content.match(/\[([^\]]+)\] GET/)[1];
  r = await run('browser_logs', { request_id: reqId });
  assert.match(r.content, /"ok":true/);

  r = await run('browser_find', { query: 'second' });
  assert.match(r.content, /link "Second page"/);
  r = await run('browser_get_text');
  assert.match(r.content, /Some intro text/);

  r = await run('browser_scroll', { direction: 'down', amount: 5 });
  assert.match(r.content, /Scrolled; page is at 0,[1-9]/);

  const shot = await tools.browser_screenshot.run({}, {});
  assert.match(shot.image, /^data:image\/jpeg;base64,/);
  assert.ok(shot.image.length > 2000, 'screenshot has content');

  r = await run('browser_key', { keys: 'cmd+a' });
  r = await run('browser_resize', { preset: 'mobile' });
  assert.match(r.content, /375×812 \(mobile\)/);
  const w = await b.javascript({ code: 'innerWidth' });
  assert.strictEqual(w.result, '375');
  await run('browser_resize', { preset: 'desktop', color_scheme: 'dark' });
  assert.strictEqual((await b.javascript({ code: "matchMedia('(prefers-color-scheme: dark)').matches" })).result, 'true');

  // Keys: typing letters and Backspace into a field, then Enter submits its form.
  r = await run('browser_read_page', { filter: 'interactive' });
  const qRef = r.content.match(/textbox "Query" \[(ref_\d+)\]/)[1];
  await run('browser_click', { ref: qRef });
  await run('browser_key', { keys: 'a b x Backspace shift+c' });
  assert.strictEqual((await b.javascript({ code: "document.getElementById('q').value" })).result, 'abC');
  r = await run('browser_key', { keys: 'Enter' });
  assert.match(r.content, /Two/);
  assert.match(b.tabs.get(b.active).wc.getURL(), /\/two\?q=abC$/);
  await run('browser_navigate', { url: 'back' });
  r = await run('browser_read_page');
  const linkRef2 = r.content.match(/link "Second page" \[(ref_\d+)\]/)[1];
  const goRef2 = r.content.match(/button "Go" \[(ref_\d+)\]/)[1];

  r = await run('browser_click', { ref: linkRef2 });
  assert.match(r.content, /Two/);
  await assert.rejects(run('browser_click', { ref: goRef2 }), /Unknown ref|no longer/);
  r = await run('browser_navigate', { url: 'back' });
  assert.match(r.content, /Test shop/);

  r = await run('browser_tabs', { action: 'new', url: base + '/two' });
  assert.match(r.content, /\* t2 .*Two/);
  r = await run('browser_tabs', { action: 'close', tab: 't2' });
  assert.doesNotMatch(r.content, /t2/);
  await assert.rejects(run('browser_navigate', { url: 'file:///etc/passwd' }), /only opens http/);

  // A page that tries to navigate itself to file:// is stopped.
  await b.javascript({ code: "location.href = 'file:///etc/hosts'" });
  await new Promise((res) => setTimeout(res, 500));
  assert.match(b.tabs.get(b.active).wc.getURL(), /^http:/);

  // Importing a sign-in from the user's own browser: a fake Firefox profile with a cookie for this site.
  const { DatabaseSync } = require('node:sqlite');
  const ci = require('../src/main/cookie-import');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'op-home-'));
  const ffDir = path.join(home, 'Library/Application Support/Firefox/Profiles/x.default');
  fs.mkdirSync(ffDir, { recursive: true });
  const db = new DatabaseSync(path.join(ffDir, 'cookies.sqlite'));
  db.exec('CREATE TABLE moz_cookies(host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER)');
  db.prepare('INSERT INTO moz_cookies VALUES (?,?,?,?,?,?,?,?)').run('127.0.0.1', 'session', 'signed-in-as-ada', '/', Math.floor(Date.now() / 1000) + 3600, 0, 1, 1);
  db.close();
  const src = ci.listSources({ home, platform: 'darwin' })[0];
  const imp = await ci.importInto(b.session(), src, '127.0.0.1');
  assert.deepStrictEqual([imp.found, imp.imported, imp.failed], [1, 1, 0]);
  r = await run('browser_navigate', { url: base + '/whoami' });
  assert.match((await b.pageText()).text, /session=signed-in-as-ada/);

  const snap = await b.snapshot();
  assert.match(snap.dataUrl, /^data:image\/jpeg/);

  b.destroy();
  server.close();
  console.log('E2E-OK');
}

app.whenReady().then(() => main().then(() => app.exit(0), (e) => { console.log('E2E-FAIL', e.stack || e); app.exit(1); }));
setTimeout(() => { console.log('E2E-FAIL timeout'); app.exit(1); }, 50000);
