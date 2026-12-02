'use strict';
// Web access: serves Operator's interface to a browser, behind a password.
//
// Anyone who signs in has full control (the same as sitting at the app: they can chat, approve
// commands and edit files on this computer), so:
//  - it's off until the owner turns it on and sets a password (scrypt-hashed in web.json, never
//    sent to the interface);
//  - it listens on 127.0.0.1 unless "other devices" is turned on; for the internet, a tunnel
//    (Tailscale Funnel, Cloudflare Tunnel) or a TLS certificate gives HTTPS;
//  - sign-ins are rate-limited, sessions are random tokens in an HttpOnly, SameSite=Strict cookie,
//    and API calls must carry a custom header from the same origin (no cross-site requests);
//  - calls that open windows or dialogs on this computer, and the web-access settings themselves,
//    are refused from the browser.
//
// Transport: POST /api/call runs one IPC handler; GET /api/events streams events (server-sent events).
// Binary arguments (ArrayBuffer, typed arrays) travel as { __b64 } and arrive as Buffers;
// undefined travels as { __u: 1 } so handlers' default parameters still apply.
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const COOKIE = 'op_session';
const SESSION_MS = 7 * 24 * 3600 * 1000; // a sign-in lasts a week
const MAX_BODY = 64 * 1024 * 1024;
const DEFAULTS = { enabled: false, port: 8710, lan: false, passwordHash: '', tlsCert: '', tlsKey: '', tailscale: 'off' }; // tailscale: 'off' | 'serve' (your devices) | 'funnel' (internet)

// Things that only make sense at the computer itself (native dialogs, Finder, browser sign-ins
// that open on this computer) and the web-access settings (a browser can't change its own lock).
const DESKTOP_ONLY = new Set([
  'workspace:pick', 'project:pickFolder', 'attachments:pick', 'voice:importModel', 'storage:reveal',
  'shell:openPath', 'shell:reveal', 'shell:openExternal', 'localnet:openSettings', 'media:askMic',
  'anthropic:login', 'connectors:gmail:connect', 'connectors:gcal:connect',
  'files:open', 'files:reveal',
  'browser:setRect', 'browser:setVisible', 'browser:setOccluded', 'browser:devtools',
  'browser:importSources', 'browser:importCookies', 'browser:clearData',
  'web:status', 'web:update', 'web:setPassword', 'web:signOutAll', 'web:tailscale', 'web:setTailscale',
]);

// Files the interface needs: the renderer and the two libraries it imports from node_modules.
const SERVED = ['src/renderer/', 'node_modules/@highlightjs/cdn-assets/', 'node_modules/marked/'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.map': 'application/json' };

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
function checkPassword(pw, stored) {
  const [kind, salt, key] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !key) return false;
  const want = Buffer.from(key, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(got, want);
}

function parseCookies(h) {
  const out = {};
  for (const part of String(h || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const decodeArgs = (v) => {
  if (Array.isArray(v)) return v.map(decodeArgs);
  if (v && typeof v === 'object') {
    if (typeof v.__b64 === 'string' && Object.keys(v).length === 1) return Buffer.from(v.__b64, 'base64');
    if (v.__u === 1 && Object.keys(v).length === 1) return undefined;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeArgs(x)]));
  }
  return v;
};
const encodeValue = (v) => {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __b64: Buffer.from(v).toString('base64') };
  if (v instanceof ArrayBuffer) return { __b64: Buffer.from(v).toString('base64') };
  return v;
};

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

class WebServer {
  /**
   * @param {object} o
   * @param {string} o.dir        settings folder (web.json lives here)
   * @param {string} o.appRoot    the app's root folder (files are served from SERVED inside it)
   * @param {Map<string, Function>} o.handlers  IPC channel -> handler
   */
  constructor({ dir, appRoot, handlers, tailscale }) {
    this.file = path.join(dir, 'web.json');
    this.ts = tailscale || null; // Tailscale (src/main/tailscale.js), optional
    this.tsResult = null; // the last share attempt: { ok, url } | { approveUrl } | { error }
    this.tsHost = ''; // e.g. my-mac.tail1234.ts.net, accepted as our own origin
    this.appRoot = appRoot;
    this.handlers = handlers;
    this.sessions = new Map(); // token -> { created, seen, ip, ua }
    this.clients = new Set(); // open event streams
    this.failures = new Map(); // ip -> { count, until }
    this.recentFailures = []; // timestamps, for a cap across all addresses
    this.server = null;
    this.error = '';
    this.settings = { ...DEFAULTS };
    try { Object.assign(this.settings, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch {}
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get tls() { return !!(this.settings.tlsCert && this.settings.tlsKey); }

  status() {
    const s = this.settings;
    const scheme = this.tls ? 'https' : 'http';
    const hosts = s.lan ? ['localhost', ...lanAddresses()] : ['localhost'];
    return {
      enabled: s.enabled, port: s.port, lan: s.lan, tlsCert: s.tlsCert, tlsKey: s.tlsKey,
      hasPassword: !!s.passwordHash, running: !!this.server?.listening, error: this.error,
      urls: this.server?.listening ? hosts.map((h) => `${scheme}://${h}:${s.port}`) : [],
      signedIn: this.sessions.size, connected: this.clients.size,
      tailscale: s.tailscale, tailscaleResult: this.tsResult,
    };
  }

  async update(patch = {}) {
    const s = this.settings;
    const oldPort = s.port;
    if ('port' in patch) {
      const p = Number(patch.port);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('Port must be a number from 1024 to 65535');
      s.port = p;
    }
    if ('lan' in patch) s.lan = !!patch.lan;
    if ('tlsCert' in patch) s.tlsCert = String(patch.tlsCert || '').trim();
    if ('tlsKey' in patch) s.tlsKey = String(patch.tlsKey || '').trim();
    if ('enabled' in patch) {
      if (patch.enabled && !s.passwordHash) throw new Error('Set a password before turning on web access');
      s.enabled = !!patch.enabled;
    }
    this.save();
    // Stop sharing the old port through Tailscale; restart() shares the new one.
    if (this.ts && s.tailscale !== 'off' && (oldPort !== s.port || !s.enabled)) await this.ts.disable({ port: oldPort }).catch(() => {});
    if (!s.enabled) this.tsResult = null;
    await this.restart();
    return this.status();
  }

  /** Tailscale's state for the settings tab. */
  async tailscaleStatus() {
    if (!this.ts) return { installed: false };
    const st = await this.ts.status(this.settings.port);
    if (st.dnsName) this.tsHost = st.dnsName;
    return { ...st, mode: this.settings.tailscale, result: this.tsResult };
  }

  /** Share through Tailscale: 'off', 'serve' (your devices) or 'funnel' (the internet). */
  async setTailscale(mode) {
    if (!['off', 'serve', 'funnel'].includes(mode)) throw new Error('Unknown Tailscale mode');
    if (!this.ts) throw new Error('Tailscale isn’t available');
    if (mode !== 'off' && !this.settings.enabled) throw new Error('Turn on web access first');
    this.settings.tailscale = mode;
    this.save();
    if (mode === 'off') { this.tsResult = null; const r = await this.ts.disable({ port: this.settings.port }); if (!r.ok) throw new Error(r.error); }
    else await this.shareTailscale();
    return this.tailscaleStatus();
  }

  async shareTailscale() {
    const s = this.settings;
    if (!this.ts || s.tailscale === 'off' || !s.enabled || !this.server?.listening) return;
    this.tsResult = await this.ts.enable({ port: s.port, mode: s.tailscale }).catch((e) => ({ ok: false, error: e.message }));
    if (this.tsResult.url) { try { this.tsHost = new URL(this.tsResult.url).hostname; } catch {} }
  }

  async setPassword(pw) {
    pw = String(pw || '');
    if (pw.length < 10) throw new Error('Use at least 10 characters');
    this.settings.passwordHash = hashPassword(pw);
    this.save();
    this.signOutAll(); // a new password ends every existing sign-in
    return this.status();
  }

  signOutAll() {
    this.sessions.clear();
    for (const c of this.clients) c.end();
    this.clients.clear();
    return this.status();
  }

  async restart() {
    await this.stop();
    if (this.settings.enabled && this.settings.passwordHash) {
      await this.start();
      await this.shareTailscale(); // keep the Tailscale address pointing here
    }
  }

  start() {
    const s = this.settings;
    this.error = '';
    return new Promise((resolve) => {
      let server;
      try {
        server = this.tls
          ? https.createServer({ cert: fs.readFileSync(s.tlsCert), key: fs.readFileSync(s.tlsKey) }, (q, r) => this.route(q, r))
          : http.createServer((q, r) => this.route(q, r));
      } catch (e) { this.error = `Couldn't read the certificate: ${e.message}`; return resolve(); }
      server.headersTimeout = 20000;
      server.requestTimeout = 0; // event streams stay open
      server.once('error', (e) => {
        this.error = e.code === 'EADDRINUSE' ? `Port ${s.port} is already in use` : e.message;
        this.server = null;
        resolve();
      });
      server.listen(s.port, s.lan ? '0.0.0.0' : '127.0.0.1', () => { this.server = server; resolve(); });
    });
  }

  stop() {
    for (const c of this.clients) c.end();
    this.clients.clear();
    const srv = this.server;
    this.server = null;
    if (!srv) return Promise.resolve();
    return new Promise((r) => { srv.close(() => r()); srv.closeAllConnections?.(); });
  }

  /** Send an event to every signed-in browser. */
  broadcast(channel, payload) {
    if (!this.clients.size) return;
    let data;
    try { data = JSON.stringify({ channel, payload }); } catch { return; }
    for (const c of this.clients) c.write(`data: ${data}\n\n`);
  }

  // ------------------------------------------------------------ requests

  // Behind a tunnel or reverse proxy on this computer every request comes from 127.0.0.1, so trust
  // its forwarding headers then (only a local process could forge them).
  clientIp(req) {
    const ip = req.socket.remoteAddress || '';
    const local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (local) {
      const fwd = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (fwd) return fwd;
    }
    return ip;
  }
  isLocal(req) { return /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress || ''); }
  secure(req) {
    if (this.tls) return true;
    if (!this.isLocal(req)) return false;
    // Behind a tunnel on this computer (Tailscale, cloudflared) the browser is on HTTPS.
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
    return req.headers['x-forwarded-proto'] === 'https' || /\.ts\.net$/i.test(host) || String(req.headers.origin || '').startsWith('https://');
  }

  session(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    const s = this.sessions.get(token);
    if (!s) return null;
    if (Date.now() - s.created > SESSION_MS) { this.sessions.delete(token); return null; }
    s.seen = Date.now();
    return { token, ...s };
  }

  // Requests that change something must come from this site: a custom header (which a cross-site
  // form or simple fetch can't send) and, when the browser says, a matching Origin.
  sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    let o;
    try { o = new URL(origin); } catch { return false; }
    if (o.host === req.headers.host) return true;
    // Through a proxy on this computer the Host header may be the local address: accept the
    // forwarded host, and our Tailscale address over HTTPS.
    if (this.isLocal(req)) {
      const fwd = String(req.headers['x-forwarded-host'] || '').split(',').map((x) => x.trim()).filter(Boolean);
      if (fwd.includes(o.host)) return true;
      if (this.tsHost && o.protocol === 'https:' && o.hostname === this.tsHost) return true;
    }
    return false;
  }

  headers(res, extra = {}) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin'); // not no-referrer: that makes Chrome send `Origin: null` on our own forms
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  }

  async route(req, res) {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400).end(); return; }
    const p = url.pathname;
    try {
      if (p === '/login') return req.method === 'POST' ? await this.login(req, res) : this.loginPage(res, url.searchParams.get('e'));
      if (p === '/logout' && req.method === 'POST') return this.logout(req, res);
      // The icon and logo are public: the sign-in page shows them before there is a session.
      if (p === '/favicon.ico') return this.file_('/src/renderer/icon.png', res);
      if (p === '/logo.svg') return this.file_('/src/renderer/logo.svg', res);
      const sess = this.session(req);
      if (p.startsWith('/api/')) {
        this.headers(res, { 'Cache-Control': 'no-store' });
        if (!sess) return this.json(res, 401, { ok: false, error: 'Signed out' });
        if (p === '/api/events' && req.method === 'GET') return this.events(req, res);
        if (p === '/api/call' && req.method === 'POST') {
          if (req.headers['x-operator-request'] !== '1' || !this.sameOrigin(req)) return this.json(res, 403, { ok: false, error: 'Forbidden' });
          return await this.call(req, res);
        }
        return this.json(res, 404, { ok: false, error: 'Not found' });
      }
      if (!sess) { this.headers(res); res.writeHead(302, { Location: '/login' }).end(); return; }
      if (p === '/' || p === '/index.html') { res.writeHead(302, { Location: '/src/renderer/index.html' }).end(); return; }
      return this.file_(p, res);
    } catch (e) {
      if (!res.headersSent) this.json(res, 500, { ok: false, error: e.message || String(e) });
      else res.end();
    }
  }

  json(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  }

  readBody(req, limit = MAX_BODY) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { reject(new Error('Request too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  file_(p, res) {
    let rel;
    try { rel = decodeURIComponent(p).replace(/^\/+/, ''); } catch { res.writeHead(400).end(); return; }
    const full = path.resolve(this.appRoot, rel);
    const inside = SERVED.some((d) => full.startsWith(path.resolve(this.appRoot, d) + path.sep));
    if (!inside || rel.includes('\0')) { res.writeHead(404).end(); return; }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404).end(); return; }
      this.headers(res, { 'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.writeHead(200).end(data);
    });
  }

  events(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    this.clients.add(res);
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
    req.on('close', () => { clearInterval(beat); this.clients.delete(res); });
  }

  async call(req, res) {
    let body;
    try { body = JSON.parse(await this.readBody(req)); } catch (e) { return this.json(res, 400, { ok: false, error: e.message }); }
    const { channel, args = [] } = body || {};
    if (typeof channel !== 'string' || !Array.isArray(args)) return this.json(res, 400, { ok: false, error: 'Bad request' });
    if (DESKTOP_ONLY.has(channel)) return this.json(res, 200, { ok: false, error: 'This is only available in the Operator app on the computer itself' });
    const fn = this.handlers.get(channel);
    if (!fn) return this.json(res, 404, { ok: false, error: `Unknown call: ${channel}` });
    try {
      const value = await fn(...decodeArgs(args));
      return this.json(res, 200, { ok: true, value: encodeValue(value) });
    } catch (err) {
      return this.json(res, 200, { ok: false, error: err.message || String(err) });
    }
  }

  // ------------------------------------------------------------ sign-in

  locked(ip) {
    const f = this.failures.get(ip);
    if (f && f.until > Date.now()) return Math.ceil((f.until - Date.now()) / 1000);
    const now = Date.now();
    this.recentFailures = this.recentFailures.filter((t) => now - t < 60000);
    if (this.recentFailures.length >= 30) return 60; // many wrong passwords from everywhere: slow down
    return 0;
  }

  fail(ip) {
    const f = this.failures.get(ip) || { count: 0, until: 0 };
    f.count++;
    // Five tries, then wait 30s, doubling each time up to 15 minutes.
    if (f.count >= 5) f.until = Date.now() + Math.min(15 * 60, 30 * 2 ** (f.count - 5)) * 1000;
    this.failures.set(ip, f);
    this.recentFailures.push(Date.now());
    if (this.failures.size > 5000) this.failures.delete(this.failures.keys().next().value);
  }

  async login(req, res) {
    this.headers(res, { 'Cache-Control': 'no-store' });
    const back = (e) => res.writeHead(303, { Location: `/login?e=${e}` }).end();
    if (!this.sameOrigin(req)) return back('origin');
    const ip = this.clientIp(req);
    if (this.locked(ip)) return back('locked');
    let pw = '';
    try { pw = new URLSearchParams(await this.readBody(req, 4096)).get('password') || ''; } catch { return back('bad'); }
    await new Promise((r) => setTimeout(r, 250)); // a steady pace for every attempt
    if (!checkPassword(pw, this.settings.passwordHash)) { this.fail(ip); return back(this.locked(ip) ? 'locked' : 'wrong'); }
    this.failures.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(token, { created: Date.now(), seen: Date.now(), ip, ua: String(req.headers['user-agent'] || '').slice(0, 200) });
    const cookie = `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${this.secure(req) ? '; Secure' : ''}`;
    res.writeHead(303, { 'Set-Cookie': cookie, Location: '/src/renderer/index.html' }).end();
  }

  logout(req, res) {
    const sess = this.session(req);
    if (sess && this.sameOrigin(req)) this.sessions.delete(sess.token);
    this.headers(res);
    res.writeHead(303, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`, Location: '/login' }).end();
  }

  loginPage(res, err) {
    const msg = { wrong: 'That password isn’t right.', locked: 'Too many tries. Wait a minute and try again.', origin: 'Sign in from this page.', bad: 'Something went wrong. Try again.' }[err] || '';
    this.headers(res, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'" });
    res.writeHead(200).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Operator</title>
<link rel="icon" type="image/png" href="/favicon.ico">
<style>
  :root { --bg:#f7f7f5; --card:#fff; --text:#1d1d1f; --muted:#6e6e73; --border:#e3e3e0; --accent:#5b5bd6; --err:#c4352b; color-scheme: light dark; }
  @media (prefers-color-scheme: dark) { :root { --bg:#1a1b26; --card:#20212e; --text:#c8cbe0; --muted:#7f85a3; --border:#2c2e40; --accent:#7aa2f7; --err:#f7768e; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--text); font:14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; padding:16px; }
  form { width:100%; max-width:360px; background:var(--card); border:1px solid var(--border); border-radius:18px; padding:28px 26px 24px; box-shadow:0 10px 40px rgba(0,0,0,.08); }
  h1 { font-size:19px; margin:0 0 4px; font-weight:650; letter-spacing:-.01em; }
  p { margin:0 0 20px; color:var(--muted); font-size:13px; }
  label { display:block; font-size:12.5px; color:var(--muted); margin-bottom:6px; }
  input { width:100%; font:inherit; color:inherit; background:transparent; border:1px solid var(--border); border-radius:10px; padding:10px 12px; outline:none; }
  input:focus { border-color:var(--accent); box-shadow:0 0 0 3px color-mix(in srgb, var(--accent) 20%, transparent); }
  button { margin-top:16px; width:100%; font:inherit; font-weight:600; color:#fff; background:var(--accent); border:0; border-radius:10px; padding:10px; cursor:pointer; }
  .err { color:var(--err); font-size:13px; margin:12px 0 0; }
  .mark { display:block; width:72px; height:72px; margin:0 0 14px -4px; }
  @media (prefers-color-scheme: dark) { .mark { margin-left:0; padding:6px; border-radius:17px; background:linear-gradient(#fff,#e9e4f5); } }
</style></head>
<body><form method="post" action="/login">
  <img class="mark" src="/logo.svg" alt="">
  <h1>Sign in to Operator</h1>
  <p>Enter the web access password set in Operator’s settings.</p>
  <label for="pw">Password</label>
  <input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
  ${msg ? `<div class="err">${msg}</div>` : ''}
  <button type="submit">Sign in</button>
</form></body></html>`);
  }
}

module.exports = { WebServer, DESKTOP_ONLY, hashPassword, checkPassword };
