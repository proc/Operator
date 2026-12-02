'use strict';
// Fake browser profiles in a temp "home": nothing here reads the real browsers or the Keychain.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const ci = require('../src/main/cookie-import');

const PASSWORD = 'fake-safe-storage-password';
const macKey = () => ({ kind: 'cbc', key: crypto.pbkdf2Sync(PASSWORD, 'saltysalt', 1003, 16, 'sha1') });

function encCbc(plain, host, hashed) {
  const k = macKey().key;
  const body = hashed ? Buffer.concat([crypto.createHash('sha256').update(host).digest(), Buffer.from(plain)]) : Buffer.from(plain);
  const c = crypto.createCipheriv('aes-128-cbc', k, Buffer.alloc(16, ' '));
  return Buffer.concat([Buffer.from('v10'), c.update(body), c.final()]);
}

const chromeTime = (unix) => BigInt(Math.round((unix + ci.CHROME_EPOCH) * 1e6));

function fakeChrome(home, { version = 24 } = {}) {
  const dir = path.join(home, 'Library/Application Support/Google/Chrome');
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'Profile 1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Personal' }, 'Profile 1': { name: 'Work' } } } }));
  const make = (file, rows) => {
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '${version}');
      CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, has_expires INTEGER)`);
    const ins = db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const r of rows) ins.run(r.host, r.name, '', encCbc(r.value, r.host, version >= 24), r.path || '/', chromeTime(r.exp ?? Date.now() / 1000 + 86400), r.secure ? 1 : 0, r.http ? 1 : 0, r.ss ?? -1, r.exp === 0 ? 0 : 1);
    db.close();
  };
  make(path.join(dir, 'Default', 'Cookies'), [
    { host: '.google.com', name: 'SID', value: 'sid-value', secure: 1, http: 1, ss: 0 },
    { host: 'accounts.google.com', name: '__Host-GAPS', value: 'gaps', secure: 1, http: 1, ss: 2 },
    { host: 'mail.google.com', name: 'OSID', value: 'osid', secure: 1, ss: 1 },
    { host: '.notgoogle.com', name: 'X', value: 'nope' },
    { host: '.example.org', name: 'Y', value: 'nope' },
    { host: '.google.com', name: 'OLD', value: 'expired', exp: 1000 },
  ]);
  make(path.join(dir, 'Profile 1', 'Cookies'), [{ host: '.github.com', name: 'gh', value: 'g' }]);
  return dir;
}

function fakeFirefox(home) {
  const dir = path.join(home, 'Library/Application Support/Firefox/Profiles/abc123.default-release');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'cookies.sqlite'));
  db.exec('CREATE TABLE moz_cookies(host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER)');
  const ins = db.prepare('INSERT INTO moz_cookies VALUES (?,?,?,?,?,?,?,?)');
  ins.run('.google.com', 'SID', 'ff-sid', '/', Math.floor(Date.now() / 1000) + 3600, 1, 1, 0);
  ins.run('mail.google.com', 'ms', 'ff-ms', '/mail', (Date.now() + 3600e3), 1, 0, 1); // milliseconds (newer Firefox)
  ins.run('.other.com', 'o', 'x', '/', 0, 0, 0, 0);
  db.close();
}

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'op-home-'));

test('finds Chrome profiles by name and Firefox profiles', () => {
  const home = tmpHome();
  fakeChrome(home);
  fakeFirefox(home);
  const s = ci.listSources({ home, platform: 'darwin' });
  assert.deepStrictEqual(s.map((x) => [x.id, x.name, x.profile]), [
    ['chrome:Default', 'Google Chrome', 'Personal'],
    ['chrome:Profile 1', 'Google Chrome', 'Work'],
    ['firefox:abc123.default-release', 'Firefox', 'default-release'],
  ]);
  assert.deepStrictEqual(ci.listSources({ home: tmpHome(), platform: 'darwin' }), []);
});

test('reads and decrypts only the chosen site’s Chrome cookies (hashed-host format)', async () => {
  const home = tmpHome();
  fakeChrome(home);
  const src = ci.listSources({ home, platform: 'darwin' })[0];
  let asked = 0;
  const { cookies } = await ci.readCookies(src, 'mail.google.com', { getKey: async () => { asked++; return macKey(); } });
  assert.strictEqual(asked, 1);
  const byName = Object.fromEntries(cookies.map((c) => [c.name, c]));
  assert.deepStrictEqual(Object.keys(byName).sort(), ['OLD', 'OSID', 'SID', '__Host-GAPS']);
  assert.strictEqual(byName.SID.value, 'sid-value');
  assert.strictEqual(byName.SID.sameSite, 'no_restriction');
  assert.strictEqual(byName['__Host-GAPS'].value, 'gaps');
  assert.ok(Math.abs(byName.SID.expires - (Date.now() / 1000 + 86400)) < 5);
  // Older format: no host hash in front of the value.
  const home2 = tmpHome();
  fakeChrome(home2, { version: 18 });
  const r2 = await ci.readCookies(ci.listSources({ home: home2, platform: 'darwin' })[0], 'google.com', { getKey: async () => macKey() });
  assert.strictEqual(r2.cookies.find((c) => c.name === 'SID').value, 'sid-value');
});

test('no matching cookies: the key is never asked for', async () => {
  const home = tmpHome();
  fakeChrome(home);
  const src = ci.listSources({ home, platform: 'darwin' })[0];
  const r = await ci.readCookies(src, 'nothing-here.dev', { getKey: async () => { throw new Error('should not ask'); } });
  assert.strictEqual(r.cookies.length, 0);
});

test('reads Firefox cookies, seconds or milliseconds', async () => {
  const home = tmpHome();
  fakeFirefox(home);
  const src = ci.listSources({ home, platform: 'darwin' }).find((x) => x.browser === 'firefox');
  const { cookies } = await ci.readCookies(src, 'google.com');
  assert.deepStrictEqual(cookies.map((c) => c.name).sort(), ['SID', 'ms']);
  for (const c of cookies) assert.ok(c.expires > Date.now() / 1000 && c.expires < Date.now() / 1000 + 7200, `${c.name} expiry in seconds`);
});

test('Windows AES-GCM values decrypt, app-bound (v20) ones are reported', () => {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([Buffer.from('v10'), iv, c.update('win-value'), c.final(), c.getAuthTag()]);
  assert.strictEqual(ci.decryptChromium(enc, { kind: 'gcm', key }, { hashed: false }), 'win-value');
  assert.throws(() => ci.decryptChromium(Buffer.from('v20xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'), { kind: 'gcm', key }, { hashed: false }), (e) => e.appBound);
});

test('converts cookies to what Electron accepts', () => {
  const now = Date.now() / 1000;
  assert.deepStrictEqual(ci.toElectron({ host: '.google.com', name: 'SID', value: 'v', path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', expires: now + 60 }, now),
    { url: 'https://google.com/', name: 'SID', value: 'v', path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', domain: '.google.com', expirationDate: now + 60 });
  const host = ci.toElectron({ host: 'accounts.google.com', name: '__Host-X', value: 'v', path: '/', secure: true, httpOnly: false, sameSite: 'strict', expires: null }, now);
  assert.strictEqual(host.domain, undefined);
  assert.strictEqual(host.expirationDate, undefined); // a session cookie
  assert.strictEqual(ci.toElectron({ host: 'a.com', name: 'n', value: 'v', path: '/', secure: false, httpOnly: false, sameSite: 'no_restriction', expires: now + 9 }, now).sameSite, 'lax');
  assert.strictEqual(ci.toElectron({ host: 'a.com', name: 'n', value: 'v', path: '/', expires: now - 1 }, now), null);
});

test('baseDomain', () => {
  assert.strictEqual(ci.baseDomain('mail.google.com'), 'google.com');
  assert.strictEqual(ci.baseDomain('.accounts.google.com'), 'google.com');
  assert.strictEqual(ci.baseDomain('www.bbc.co.uk'), 'bbc.co.uk');
  assert.strictEqual(ci.baseDomain('github.com'), 'github.com');
  assert.strictEqual(ci.baseDomain('localhost'), 'localhost');
  assert.strictEqual(ci.baseDomain('127.0.0.1'), '127.0.0.1');
});

test('a browser folder this app may not read is listed, with a clear error', { skip: process.getuid?.() === 0 }, async () => {
  const home = tmpHome();
  const dir = fakeChrome(home);
  fs.chmodSync(dir, 0o000);
  try {
    const s = ci.listSources({ home, platform: 'darwin' });
    assert.deepStrictEqual(s.map((x) => [x.id, x.blocked]), [['chrome:blocked', true]]);
    await assert.rejects(ci.readCookies(s[0], 'google.com'), /isn't letting Operator read Google Chrome|isn't allowed to read/);
  } finally { fs.chmodSync(dir, 0o755); }
});
