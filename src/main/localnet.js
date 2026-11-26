'use strict';
// macOS Local Network privacy: an app must be allowed before it can reach devices on the local
// network (a model server at 10.x / 192.168.x, a *.local host). There's no API to read the
// setting. The first connection attempt makes macOS ask the user, and while it's not allowed,
// connections fail at once with "host unreachable". So: probe the address, and treat a fast
// EHOSTUNREACH/ENETUNREACH as "blocked". (A host that's really down usually takes seconds to fail.)
const net = require('net');

const PRIVATE = /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** The host and port of a URL that's on the local network (not loopback), or null. */
function lanTarget(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const lan = PRIVATE.test(host) || /\.local$/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe80:/i.test(host);
  if (!lan) return null;
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  return { host, port, label: `${host}:${port}` };
}

const BLOCKED_CODES = /EHOSTUNREACH|ENETUNREACH/;

/**
 * Try to open a TCP connection. Resolves with
 *  'ok' (connected), 'blocked' (fast host/network unreachable: likely macOS's Local Network setting),
 *  'unreachable' (timed out or refused: the server is down or the address is wrong), or 'not-lan'.
 */
function probe(url, { timeoutMs = 4000, fastMs = 1000 } = {}) {
  const t = lanTarget(url);
  if (!t) return Promise.resolve('not-lan');
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = net.connect({ host: t.host, port: t.port });
    const done = (r) => { clearTimeout(timer); sock.destroy(); resolve(r); };
    const timer = setTimeout(() => done('unreachable'), timeoutMs);
    sock.once('connect', () => done('ok'));
    sock.once('error', (e) => {
      if (e.code === 'ECONNREFUSED') return done('ok-refused'); // reachable; nothing listening on that port
      done(BLOCKED_CODES.test(e.code || '') && Date.now() - started < fastMs ? 'blocked' : 'unreachable');
    });
  });
}

/** Is this connection error macOS blocking the local network (rather than the server being down)? */
function looksBlocked(err, url) {
  if (process.platform !== 'darwin' || !lanTarget(url)) return false;
  const code = err?.cause?.code || err?.code || '';
  return BLOCKED_CODES.test(code) || /EHOSTUNREACH|ENETUNREACH|No route to host/i.test(String(err?.cause?.message || err?.message || ''));
}

const SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork';

module.exports = { lanTarget, probe, looksBlocked, SETTINGS_URL };
