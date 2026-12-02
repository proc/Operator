'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebServer } = require('../src/main/webserver.js');

const PW = 'a long test password';

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-web-'));
  const handlers = new Map([
    ['app:info', () => ({ version: 'test' })],
    ['echo', (...a) => a],
    ['bytes', (b) => ({ len: b.length, first: b[0] })],
    ['boom', () => { throw new Error('nope'); }],
    ['opts', (id, opts = {}) => ({ hasOpts: !!opts && typeof opts === 'object' })],
    ['workspace:pick', () => '/should/not/run'],
    ['web:setPassword', () => 'should not run'],
  ]);
  const web = new WebServer({ dir, appRoot: path.join(__dirname, '..'), handlers });
  await web.setPassword(PW);
  web.settings.enabled = true;
  web.settings.port = 0; // any free port (the settings UI requires 1024+)
  await web.start();
  const base = `http://127.0.0.1:${web.server.address().port}`;
  return { web, base, dir };
}

const login = (base, pw, headers = {}) => fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ password: pw }) });
const cookieOf = (r) => (r.headers.get('set-cookie') || '').split(';')[0];
const call = (base, cookie, channel, args = [], headers = { 'X-Operator-Request': '1' }) =>
  fetch(base + '/api/call', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers }, body: JSON.stringify({ channel, args }) });

test('signed-out visitors only get the sign-in page', async () => {
  const { web, base } = await setup();
  try {
    let r = await fetch(base + '/', { redirect: 'manual' });
    assert.strictEqual(r.status, 302); assert.strictEqual(r.headers.get('location'), '/login');
    r = await fetch(base + '/src/renderer/index.html', { redirect: 'manual' });
    assert.strictEqual(r.status, 302);
    r = await fetch(base + '/login');
    assert.match(await r.text(), /Sign in to Operator/);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    // the sign-in page's logo and the favicon are served without a session
    r = await fetch(base + '/logo.svg');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.headers.get('content-type'), 'image/svg+xml');
    assert.match(await r.text(), /<svg /);
    r = await fetch(base + '/favicon.ico');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.headers.get('content-type'), 'image/png');
    r = await call(base, '', 'app:info');
    assert.strictEqual(r.status, 401);
    r = await fetch(base + '/api/events');
    assert.strictEqual(r.status, 401);
  } finally { await web.stop(); }
});

test('sign-in sets a strict HttpOnly cookie and calls run handlers', async () => {
  const { web, base } = await setup();
  try {
    const r = await login(base, PW);
    assert.strictEqual(r.status, 303);
    const sc = r.headers.get('set-cookie');
    assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/); assert.doesNotMatch(sc, /Secure/);
    const c = cookieOf(r);
    let j = await (await call(base, c, 'echo', [1, 'two', { three: 3 }])).json();
    assert.deepStrictEqual(j, { ok: true, value: [1, 'two', { three: 3 }] });
    j = await (await call(base, c, 'bytes', [{ __b64: Buffer.from([7, 8, 9]).toString('base64') }])).json();
    assert.deepStrictEqual(j.value, { len: 3, first: 7 });
    j = await (await call(base, c, 'opts', ['id', { __u: 1 }])).json();
    assert.deepStrictEqual(j.value, { hasOpts: true }); // undefined arrives as undefined, so `opts = {}` applies
    j = await (await call(base, c, 'boom')).json();
    assert.deepStrictEqual(j, { ok: false, error: 'nope' });
    // The app page and its libraries are served; nothing else in the app folder is.
    assert.strictEqual((await fetch(base + '/src/renderer/index.html', { headers: { Cookie: c } })).status, 200);
    assert.strictEqual((await fetch(base + '/node_modules/marked/lib/marked.esm.js', { headers: { Cookie: c } })).status, 200);
    for (const p of ['/src/main/main.js', '/package.json', '/src/renderer/../main/main.js', '/src/renderer/%2e%2e/main/main.js', '/src/renderer/..%2fmain%2fmain.js']) {
      assert.strictEqual((await fetch(base + p, { headers: { Cookie: c } })).status, 404, p);
    }
  } finally { await web.stop(); }
});

test('cross-site requests and desktop-only calls are refused', async () => {
  const { web, base } = await setup();
  try {
    const c = cookieOf(await login(base, PW));
    assert.strictEqual((await call(base, c, 'echo', [], {})).status, 403); // no custom header
    assert.strictEqual((await call(base, c, 'echo', [], { 'X-Operator-Request': '1', Origin: 'https://evil.example' })).status, 403);
    for (const ch of ['workspace:pick', 'web:setPassword']) {
      const j = await (await call(base, c, ch)).json();
      assert.strictEqual(j.ok, false); assert.match(j.error, /only available in the Operator app/);
    }
    assert.strictEqual((await call(base, c, 'nope:nothing')).status, 404);
    // Signing in from another site's form doesn't work either.
    const r = await login(base, PW, { Origin: 'https://evil.example' });
    assert.match(r.headers.get('location'), /e=origin/); assert.strictEqual(r.headers.get('set-cookie'), null);
  } finally { await web.stop(); }
});

test('wrong passwords are rate-limited', async () => {
  const { web, base } = await setup();
  try {
    for (let i = 0; i < 4; i++) assert.match((await login(base, 'wrong')).headers.get('location'), /e=wrong/);
    assert.match((await login(base, 'wrong')).headers.get('location'), /e=locked/);
    // Locked out: even the right password waits.
    const r = await login(base, PW);
    assert.match(r.headers.get('location'), /e=locked/); assert.strictEqual(r.headers.get('set-cookie'), null);
  } finally { await web.stop(); }
});

test('events reach signed-in browsers; a new password signs everyone out', async () => {
  const { web, base } = await setup();
  try {
    const c = cookieOf(await login(base, PW));
    const ac = new AbortController();
    const r = await fetch(base + '/api/events', { headers: { Cookie: c }, signal: ac.signal });
    assert.strictEqual(r.headers.get('content-type'), 'text/event-stream');
    const reader = r.body.getReader();
    await new Promise((s) => setTimeout(s, 50));
    web.broadcast('agent:event', { type: 'delta', text: 'hi' });
    let got = '';
    while (!got.includes('delta')) got += new TextDecoder().decode((await reader.read()).value);
    assert.match(got, /"channel":"agent:event"/);
    ac.abort();
    await web.setPassword('another long password');
    assert.strictEqual((await call(base, c, 'app:info')).status, 401);
    assert.strictEqual((await login(base, PW)).headers.get('set-cookie'), null);
  } finally { await web.stop(); }
});

test('settings: password required, port checked, saved without the password itself', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-web-'));
  const web = new WebServer({ dir, appRoot: path.join(__dirname, '..'), handlers: new Map() });
  await assert.rejects(web.update({ enabled: true }), /Set a password/);
  await assert.rejects(web.setPassword('short'), /10 characters/);
  await assert.rejects(web.update({ port: 80 }), /1024/);
  await web.setPassword(PW);
  const saved = fs.readFileSync(path.join(dir, 'web.json'), 'utf8');
  assert.doesNotMatch(saved, new RegExp(PW)); assert.match(saved, /scrypt\$/);
  if (process.platform !== 'win32') assert.strictEqual((fs.statSync(path.join(dir, 'web.json')).mode & 0o777), 0o600); // Windows has no Unix file modes
  assert.strictEqual('passwordHash' in web.status(), false);
  await web.stop();
});

test('a browser form post from the page itself is accepted', async () => {
  const { web, base } = await setup();
  try {
    const page = await fetch(base + '/login');
    assert.strictEqual(page.headers.get('referrer-policy'), 'same-origin'); // no-referrer would make Chrome send Origin: null
    const r = await login(base, PW, { Origin: base });
    assert.ok(cookieOf(r).startsWith('op_session='));
    assert.match((await login(base, PW, { Origin: 'null' })).headers.get('location'), /e=origin/);
  } finally { await web.stop(); }
});
