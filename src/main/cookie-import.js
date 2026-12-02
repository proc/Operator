'use strict';
// Import a site's sign-in (its cookies) from a browser the user already uses into Operator's
// browser pane. Some sites, Google first of all, refuse to sign in inside an app's embedded
// browser; copying the session the user already has avoids that sign-in page entirely.
//
// Supported: Chrome, Brave, Edge, Chromium, Arc, Vivaldi (macOS, Windows, Linux) and Firefox.
// Only cookies for the domain the user picks are read. On macOS, reading a Chrome-family
// browser's cookie key asks the user's permission through the Keychain.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const CHROMIUM = [
  { id: 'chrome', name: 'Google Chrome', mac: 'Google/Chrome', win: 'Google/Chrome/User Data', linux: 'google-chrome', keychain: 'Chrome Safe Storage', linuxApp: 'chrome' },
  { id: 'brave', name: 'Brave', mac: 'BraveSoftware/Brave-Browser', win: 'BraveSoftware/Brave-Browser/User Data', linux: 'BraveSoftware/Brave-Browser', keychain: 'Brave Safe Storage', linuxApp: 'brave' },
  { id: 'edge', name: 'Microsoft Edge', mac: 'Microsoft Edge', win: 'Microsoft/Edge/User Data', linux: 'microsoft-edge', keychain: 'Microsoft Edge Safe Storage', linuxApp: 'chromium' },
  { id: 'arc', name: 'Arc', mac: 'Arc/User Data', win: null, linux: null, keychain: 'Arc Safe Storage' },
  { id: 'vivaldi', name: 'Vivaldi', mac: 'Vivaldi', win: 'Vivaldi/User Data', linux: 'vivaldi', keychain: 'Vivaldi Safe Storage', linuxApp: 'vivaldi' },
  { id: 'chromium', name: 'Chromium', mac: 'Chromium', win: 'Chromium/User Data', linux: 'chromium', keychain: 'Chromium Safe Storage', linuxApp: 'chromium' },
];

function roots({ home = os.homedir(), platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') return { chromium: path.join(home, 'Library/Application Support'), firefox: path.join(home, 'Library/Application Support/Firefox/Profiles') };
  if (platform === 'win32') return { chromium: env.LOCALAPPDATA || path.join(home, 'AppData/Local'), firefox: path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), 'Mozilla/Firefox/Profiles') };
  return { chromium: path.join(home, '.config'), firefox: path.join(home, '.mozilla/firefox') };
}

const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };

/**
 * Browsers and profiles found on this computer:
 * [{ id: 'chrome:Default', browser: 'chrome', name: 'Google Chrome', profile: 'Work', file }]
 */
function listSources(o = {}) {
  const platform = o.platform || process.platform;
  const r = roots({ ...o, platform });
  const out = [];
  for (const b of CHROMIUM) {
    const rel = platform === 'darwin' ? b.mac : platform === 'win32' ? b.win : b.linux;
    if (!rel) continue;
    const dir = path.join(r.chromium, rel);
    if (!exists(dir)) continue;
    let names = {};
    try { names = JSON.parse(fs.readFileSync(path.join(dir, 'Local State'), 'utf8')).profile?.info_cache || {}; } catch {}
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch (e) {
      // There, but this app may not look inside (macOS privacy settings, or a sandbox).
      if (e.code === 'EACCES' || e.code === 'EPERM') out.push({ id: `${b.id}:blocked`, browser: b.id, name: b.name, profile: '', blocked: true });
      continue;
    }
    for (const p of entries.filter((e) => e === 'Default' || /^Profile \d+$/.test(e)).sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, undefined, { numeric: true })))) {
      const file = [path.join(dir, p, 'Network', 'Cookies'), path.join(dir, p, 'Cookies')].find(exists);
      if (file) out.push({ id: `${b.id}:${p}`, browser: b.id, name: b.name, profile: names[p]?.name || p, file, userData: dir });
    }
  }
  if (exists(r.firefox)) {
    let entries = [];
    try { entries = fs.readdirSync(r.firefox); } catch {}
    for (const p of entries) {
      const file = path.join(r.firefox, p, 'cookies.sqlite');
      if (exists(file)) out.push({ id: `firefox:${p}`, browser: 'firefox', name: 'Firefox', profile: p.replace(/^[a-z0-9]+\./, ''), file });
    }
  }
  return out;
}

/** "mail.google.com" -> "google.com"; keeps two-part country suffixes ("bbc.co.uk"). */
function baseDomain(host) {
  const h = String(host || '').toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!h || /^\d+(\.\d+){3}$/.test(h) || h === 'localhost' || h.includes(':')) return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const sld = parts.at(-2);
  const twoPart = parts.at(-1).length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go|gob|mil)$/.test(sld);
  return parts.slice(twoPart ? -3 : -2).join('.');
}

/** Whether a cookie's host belongs to `domain` (the domain itself or a subdomain). */
const matches = (host, domain) => { const h = String(host).replace(/^\./, '').toLowerCase(); return h === domain || h.endsWith('.' + domain); };

/** Open a copy of an SQLite file: browsers keep theirs locked while running. */
function openCopy(file) {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-cookies-'));
  const copy = path.join(dir, 'db');
  fs.copyFileSync(file, copy);
  for (const ext of ['-wal', '-shm', '-journal']) if (exists(file + ext)) fs.copyFileSync(file + ext, copy + ext);
  const db = new DatabaseSync(copy, { readOnly: false });
  return { db, done: () => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); } };
}

// ------------------------------------------------------------------ Chrome-family decryption

const run = (bin, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout: 120000, maxBuffer: 1 << 20, ...opts }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(String(stdout).trim())));
});

/**
 * The key a Chrome-family browser encrypts cookies with: { kind: 'cbc', key } on macOS/Linux,
 * { kind: 'gcm', key } on Windows. On macOS this is where the Keychain asks the user.
 */
async function chromiumKey(src, { platform = process.platform } = {}) {
  const b = CHROMIUM.find((x) => x.id === src.browser);
  if (platform === 'darwin') {
    let pw;
    try { pw = await run('security', ['find-generic-password', '-w', '-s', b.keychain]); } catch (e) {
      if (/could not be found/i.test(e.stderr || '')) throw new Error(`${b.name}'s cookie key isn't in the Keychain. Open ${b.name} once, then try again.`);
      throw new Error(`The Keychain didn't give Operator ${b.name}'s cookie key (${/denied|cancel|-128|user interaction/i.test(e.stderr || e.message) ? 'you chose Deny' : (e.stderr || e.message).trim()}). Try again and choose Allow.`);
    }
    return { kind: 'cbc', key: crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1') };
  }
  if (platform === 'win32') {
    const state = JSON.parse(fs.readFileSync(path.join(src.userData, 'Local State'), 'utf8'));
    const enc = Buffer.from(state.os_crypt?.encrypted_key || '', 'base64');
    if (enc.subarray(0, 5).toString() !== 'DPAPI') throw new Error(`Couldn't find ${b.name}'s cookie key.`);
    const ps = `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${enc.subarray(5).toString('base64')}'), $null, 'CurrentUser'))`;
    const key = Buffer.from(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]), 'base64');
    return { kind: 'gcm', key };
  }
  // Linux: the libsecret password if there is one, else Chrome's built-in default.
  let pw = 'peanuts';
  try { pw = (await run('secret-tool', ['lookup', 'application', b.linuxApp || 'chrome'])) || pw; } catch {}
  return { kind: 'cbc', key: crypto.pbkdf2Sync(pw, 'saltysalt', 1, 16, 'sha1'), fallback: crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1') };
}

/** Decrypt one `encrypted_value`. `hashed`: Chrome 130+ prefixes the plaintext with SHA-256(host). */
function decryptChromium(buf, k, { hashed }) {
  if (!buf || !buf.length) return '';
  const tag = buf.subarray(0, 3).toString();
  if (tag === 'v20') throw Object.assign(new Error('app-bound'), { appBound: true });
  if (tag !== 'v10' && tag !== 'v11') return buf.toString('utf8'); // very old, unencrypted
  let out;
  if (k.kind === 'gcm') {
    const iv = buf.subarray(3, 15), data = buf.subarray(15, buf.length - 16), authTag = buf.subarray(buf.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', k.key, iv);
    d.setAuthTag(authTag);
    out = Buffer.concat([d.update(data), d.final()]);
  } else {
    const dec = (key) => { const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' ')); return Buffer.concat([d.update(buf.subarray(3)), d.final()]); };
    try { out = dec(k.key); } catch (e) { if (!k.fallback || tag !== 'v10') throw e; out = dec(k.fallback); }
  }
  return (hashed ? out.subarray(32) : out).toString('utf8');
}

const CHROME_EPOCH = 11644473600; // seconds from 1601-01-01 to 1970-01-01
const SAMESITE = { '-1': 'unspecified', 0: 'no_restriction', 1: 'lax', 2: 'strict' };

async function readChromium(src, domain, o = {}) {
  const { db, done } = openCopy(src.file);
  try {
    let version = 0;
    try { version = Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value) || 0; } catch {}
    // Expiry times are microseconds since 1601: too big for a JS number, so read them as BigInts.
    const stmt = db.prepare('SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, has_expires FROM cookies');
    stmt.setReadBigInts(true);
    const rows = stmt.all().filter((r) => matches(r.host_key, domain));
    if (!rows.length) return { cookies: [], skipped: 0 };
    const key = await (o.getKey || chromiumKey)(src, o);
    const cookies = [];
    let skipped = 0, appBound = 0;
    for (const r of rows) {
      let value = r.value;
      if (!value && r.encrypted_value?.length) {
        try { value = decryptChromium(Buffer.from(r.encrypted_value), key, { hashed: version >= 24 }); } catch (e) { if (e.appBound) appBound++; else skipped++; continue; }
      }
      const expires = Number(BigInt(r.expires_utc) / 1000000n) - CHROME_EPOCH;
      cookies.push({
        host: r.host_key, name: r.name, value, path: r.path || '/', secure: !!r.is_secure, httpOnly: !!r.is_httponly,
        sameSite: SAMESITE[String(r.samesite)] || 'unspecified', expires: Number(r.has_expires) && expires > 0 ? expires : null,
      });
    }
    if (appBound && !cookies.length) throw new Error(`This version of ${src.name} locks its cookies to ${src.name} itself, so other apps can't import them. Try Firefox, or sign in in Operator's browser directly.`);
    return { cookies, skipped: skipped + appBound };
  } finally { done(); }
}

function readFirefox(src, domain) {
  const { db, done } = openCopy(src.file);
  try {
    const rows = db.prepare('SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies').all().filter((r) => matches(r.host, domain));
    return {
      cookies: rows.map((r) => {
        let exp = Number(r.expiry) || 0;
        if (exp > 1e11) exp = Math.floor(exp / 1000); // newer Firefox stores milliseconds
        return { host: r.host, name: r.name, value: r.value, path: r.path || '/', secure: !!r.isSecure, httpOnly: !!r.isHttpOnly, sameSite: { 0: 'no_restriction', 1: 'lax', 2: 'strict' }[r.sameSite] || 'unspecified', expires: exp > 0 ? exp : null };
      }),
      skipped: 0,
    };
  } finally { done(); }
}

/** Cookies for `domain` (and its subdomains) from one source. */
async function readCookies(src, domain, o = {}) {
  if (src.blocked) throw new Error(blockedMessage(src));
  const d = baseDomain(domain);
  if (!d) throw new Error('Pick a site to import.');
  return src.browser === 'firefox' ? readFirefox(src, d) : readChromium(src, d, o);
}

function blockedMessage(src) {
  return process.platform === 'darwin'
    ? `macOS isn't letting Operator read ${src.name}'s profile folder. Open System Settings → Privacy & Security → Full Disk Access, turn on Operator (or the app you started it from), restart Operator and try again.`
    : `Operator isn't allowed to read ${src.name}'s profile folder.`;
}

/** A cookie in the shape Electron's session.cookies.set() takes. */
function toElectron(c, now = Date.now() / 1000) {
  const host = c.host.replace(/^\./, '');
  const out = { url: `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`, name: c.name, value: c.value, path: c.path || '/', secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite };
  // A leading dot means "and subdomains"; __Host- cookies must not name a domain.
  if (c.host.startsWith('.') && !c.name.startsWith('__Host-')) out.domain = c.host;
  if (c.expires) { if (c.expires < now) return null; out.expirationDate = c.expires; }
  if (out.sameSite === 'no_restriction' && !out.secure) out.sameSite = 'lax'; // Chromium rejects SameSite=None without Secure
  return out;
}

/** Copy the cookies into an Electron session. Returns { imported, failed, skipped }. */
async function importInto(ses, src, domain, o = {}) {
  const { cookies, skipped } = await readCookies(src, domain, o);
  let imported = 0, failed = 0;
  for (const c of cookies) {
    const e = toElectron(c);
    if (!e) continue; // expired
    try { await ses.cookies.set(e); imported++; } catch { failed++; }
  }
  await ses.cookies.flushStore?.().catch?.(() => {});
  return { imported, failed, skipped, domain: baseDomain(domain), found: cookies.length };
}

module.exports = { listSources, readCookies, importInto, toElectron, baseDomain, decryptChromium, CHROMIUM, CHROME_EPOCH };
