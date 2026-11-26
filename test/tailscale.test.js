'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Tailscale, parseServe } = require('../src/main/tailscale.js');
const { WebServer } = require('../src/main/webserver.js');

const BIN = path.join(__dirname, 'fake-tailscale.js');
// The stand-in CLI is a script with a #! line, which Windows can't run directly.
const posix = { skip: process.platform === 'win32' && 'needs a POSIX shell to run the stand-in Tailscale CLI' };
function fake(state = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ts-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ backend: 'Running', dns: 'my-mac.tail1234.ts.net.', map: {}, ...state }));
  process.env.FAKE_TS_DIR = dir;
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  return { ts: new Tailscale({ bin: BIN, waitMs: 1500 }), read };
}

test('not installed / signed out / running', posix, async () => {
  assert.deepStrictEqual(await new Tailscale({ bin: null }).status(8710), { installed: false });
  let { ts } = fake({ backend: 'NeedsLogin', authUrl: 'https://login.tailscale.com/a/xyz' });
  let st = await ts.status(8710);
  assert.strictEqual(st.running, false); assert.strictEqual(st.loginUrl, 'https://login.tailscale.com/a/xyz');
  assert.match((await ts.enable({ port: 8710, mode: 'serve' })).error, /Sign in to Tailscale/);
  ({ ts } = fake());
  st = await ts.status(8710);
  assert.strictEqual(st.running, true); assert.strictEqual(st.dnsName, 'my-mac.tail1234.ts.net'); assert.strictEqual(st.mapping, null);
});

test('share privately, switch to Funnel, then off: only our mapping is touched', posix, async () => {
  const { ts, read } = fake({ map: { 443: { target: 'http://127.0.0.1:3000', funnel: false } } }); // the user's own app on 443
  let r = await ts.enable({ port: 8710, mode: 'serve' });
  assert.deepStrictEqual(r, { ok: true, url: 'https://my-mac.tail1234.ts.net:8443' }); // 443 was taken
  assert.deepStrictEqual(read().map['8443'], { target: 'http://127.0.0.1:8710', funnel: false });
  assert.ok(read().calls.includes('serve --bg --https=8443 http://127.0.0.1:8710'));
  r = await ts.enable({ port: 8710, mode: 'serve' }); // already shared: nothing to do
  assert.strictEqual(r.ok, true);
  r = await ts.enable({ port: 8710, mode: 'funnel' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(read().map['8443'].funnel, true);
  await ts.disable({ port: 8710 });
  assert.deepStrictEqual(Object.keys(read().map), ['443']); // the user's mapping is still there
  assert.ok(!read().calls.some((c) => c.includes('reset')));
});

test('Funnel not allowed yet: returns the approval link instead of hanging', posix, async () => {
  const { ts } = fake({ needFunnelApproval: true });
  const t0 = Date.now();
  const r = await ts.enable({ port: 8710, mode: 'funnel' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.approveUrl, 'https://login.tailscale.com/f/funnel?node=nABC123');
  assert.strictEqual(r.needs, 'funnel');
  assert.ok(Date.now() - t0 < 5000);
});

test('parseServe reads mappings defensively', () => {
  const j = { Web: { 'h.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8710' } } }, 'h.ts.net:10000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:87100' } } } }, AllowFunnel: { 'h.ts.net:443': true } };
  assert.deepStrictEqual(parseServe(j, 8710).filter((m) => m.mine), [{ httpsPort: 443, funnel: true, target: 'http://127.0.0.1:8710', mine: true }]);
  assert.deepStrictEqual(parseServe(null, 8710), []);
  assert.deepStrictEqual(parseServe({ Web: 'junk' }, 8710), []);
});

test('web access shares through Tailscale, follows port changes, stops when turned off; Tailscale origin accepted', posix, async () => {
  const { ts, read } = fake();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-web-'));
  const web = new WebServer({ dir, appRoot: path.join(__dirname, '..'), handlers: new Map([['app:info', () => 1]]), tailscale: ts });
  await assert.rejects(web.setTailscale('serve'), /Turn on web access first/);
  await web.setPassword('a long test password');
  await web.update({ enabled: true, port: 18711 });
  let st = await web.setTailscale('serve');
  assert.strictEqual(st.result.url, 'https://my-mac.tail1234.ts.net');
  assert.strictEqual(read().map['443'].target, 'http://127.0.0.1:18711');
  // Signing in through the Tailscale address: the proxy may pass Host as the local address.
  const base = `http://127.0.0.1:18711`;
  const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://my-mac.tail1234.ts.net' }, body: 'password=a+long+test+password' });
  assert.match(r.headers.get('set-cookie') || '', /op_session=.*Secure/);
  const evil = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.ts.net' }, body: 'password=a+long+test+password' });
  assert.match(evil.headers.get('location'), /e=origin/);
  // A new port moves the mapping; turning web access off removes it.
  await web.update({ port: 18712 });
  assert.strictEqual(read().map['443'].target, 'http://127.0.0.1:18712');
  await web.update({ enabled: false });
  assert.deepStrictEqual(read().map, {});
  await web.stop();
});
