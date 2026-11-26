'use strict';
// Tailscale for web access: put Operator's web server behind an HTTPS address on the user's
// tailnet, either privately (`tailscale serve`: only the user's own devices on Tailscale) or
// publicly (`tailscale funnel`: anyone on the internet, still behind the web access password).
//
// No ports to open on the router, no certificate to manage: Tailscale terminates HTTPS at
// https://<machine>.<tailnet>.ts.net and forwards to http://127.0.0.1:<port>.
//
// Per Tailscale's docs: the proxy target must be http://127.0.0.1:<port>; Funnel only listens on
// 443, 8443 or 10000; a mapping is removed with the same flags plus `off` (never `reset`, which
// would clear the user's other mappings); the App Store / standalone app bundles the CLI, which
// needs TAILSCALE_BE_CLI=1 to act as a command. The JSON formats aren't documented, so parsing is
// defensive.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const FUNNEL_PORTS = [443, 8443, 10000];
const CANDIDATES = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/bin/tailscale',
  ...(process.platform === 'win32' ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')] : []),
];
const EXE = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';

function findBinary() {
  if (process.env.OPERATOR_TAILSCALE_BIN) return process.env.OPERATOR_TAILSCALE_BIN; // tests
  for (const p of CANDIDATES) { try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {} }
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, EXE);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

const URL_RE = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/;

/**
 * Run the CLI. Resolves { code, out, timedOut }; never rejects. With `stopOn`, a command that
 * prints a match and keeps waiting (Tailscale waiting for the user to allow Funnel) is stopped
 * shortly after, instead of at the timeout.
 */
function run(bin, args, timeoutMs = 15000, stopOn = null) {
  return new Promise((resolve) => {
    let out = '';
    const child = execFile(bin, args, { env: { ...process.env, TAILSCALE_BE_CLI: '1' }, timeout: 0, maxBuffer: 4 * 1024 * 1024 }, (err) => {
      clearTimeout(timer);
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out, timedOut });
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    let early = null;
    const seen = () => { if (stopOn && !early && stopOn.test(out)) early = setTimeout(() => { timedOut = true; child.kill(); }, 800); };
    child.stdout?.on('data', (d) => { out += d; seen(); });
    child.stderr?.on('data', (d) => { out += d; seen(); });
    child.on('exit', () => clearTimeout(early));
    child.on('error', (e) => { out += String(e.message || e); });
  });
}

/** Our mappings in `serve status --json`: [{ httpsPort, funnel, target }] for targets on `port`. */
function parseServe(json, port) {
  const out = [];
  if (!json || typeof json !== 'object') return out;
  const web = json.Web || json.web || {};
  const allow = json.AllowFunnel || json.allowFunnel || {};
  for (const [hostPort, cfg] of Object.entries(web)) {
    const httpsPort = Number(String(hostPort).split(':').pop()) || 443;
    for (const h of Object.values(cfg?.Handlers || cfg?.handlers || {})) {
      const target = String(h?.Proxy || h?.proxy || '');
      if (!target) continue;
      const mine = port == null || new RegExp(`(127\\.0\\.0\\.1|localhost):${port}(/|$)`).test(target);
      out.push({ httpsPort, funnel: !!allow[hostPort], target, mine });
    }
  }
  return out;
}

class Tailscale {
  constructor({ bin, waitMs = 25000 } = {}) {
    this.bin = bin === undefined ? findBinary() : bin;
    this.waitMs = waitMs; // how long to wait for `serve/funnel --bg` (it may wait for the user to allow Funnel)
  }

  /** Installed? Signed in? The machine's HTTPS name and our current mapping. */
  async status(port) {
    if (!this.bin) return { installed: false };
    const st = await run(this.bin, ['status', '--json'], 8000);
    let j = null;
    try { j = JSON.parse(st.out); } catch {}
    if (!j) return { installed: true, running: false, state: 'Unknown', error: (st.out || '').trim().slice(0, 300) || 'Tailscale didn’t answer' };
    const state = j.BackendState || 'Unknown';
    const dnsName = String(j.Self?.DNSName || '').replace(/\.$/, '');
    const res = { installed: true, running: state === 'Running', state, dnsName, loginUrl: j.AuthURL || '', tailnet: j.CurrentTailnet?.Name || '' };
    if (res.running) {
      const sv = await run(this.bin, ['serve', 'status', '--json'], 8000);
      let sj = null;
      try { sj = JSON.parse(sv.out || '{}'); } catch {}
      const all = parseServe(sj, port);
      const mine = all.find((m) => m.mine) || null;
      res.mapping = mine ? { httpsPort: mine.httpsPort, funnel: mine.funnel } : null;
      res.usedPorts = all.filter((m) => !m.mine).map((m) => m.httpsPort);
      res.url = mine && dnsName ? `https://${dnsName}${mine.httpsPort === 443 ? '' : `:${mine.httpsPort}`}` : '';
    }
    return res;
  }

  /**
   * Share http://127.0.0.1:<port> on the tailnet (mode 'serve') or the internet (mode 'funnel').
   * Resolves { ok, url } or { ok: false, approveUrl } when Tailscale wants the user to allow
   * HTTPS / Funnel for the tailnet first, or { ok: false, error }.
   */
  async enable({ port, mode }) {
    if (!this.bin) return { ok: false, error: 'Tailscale isn’t installed' };
    const st = await this.status(port);
    if (!st.running) return { ok: false, error: st.state === 'NeedsLogin' ? 'Sign in to Tailscale first' : `Tailscale isn’t running (${st.state})`, loginUrl: st.loginUrl };
    const funnel = mode === 'funnel';
    // Already shared the way we want.
    if (st.mapping && st.mapping.funnel === funnel) return { ok: true, url: st.url };
    if (st.mapping) await this.disable({ port }); // switching between private and public
    // A port the user already uses for something else is left alone.
    const free = FUNNEL_PORTS.filter((p) => !(st.usedPorts || []).includes(p));
    if (!free.length) return { ok: false, error: 'Tailscale’s HTTPS ports 443, 8443 and 10000 are all in use by other services' };
    const httpsPort = free[0];
    const r = await run(this.bin, [funnel ? 'funnel' : 'serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${port}`], this.waitMs, URL_RE);
    const approve = r.out.match(URL_RE)?.[0];
    if (approve && (r.code !== 0 || r.timedOut)) return { ok: false, approveUrl: approve, needs: funnel ? 'funnel' : 'https' };
    if (r.code !== 0 || r.timedOut) return { ok: false, error: (r.out || 'Tailscale didn’t answer').trim().split('\n').slice(-3).join(' ').slice(0, 300) };
    const after = await this.status(port);
    if (!after.mapping) return { ok: false, error: 'Tailscale accepted the command but isn’t sharing Operator. Try again.' };
    return { ok: true, url: after.url };
  }

  /** Stop sharing our port (only our mapping). */
  async disable({ port }) {
    if (!this.bin) return { ok: true };
    const st = await this.status(port);
    if (!st.running || !st.mapping) return { ok: true };
    const r = await run(this.bin, [st.mapping.funnel ? 'funnel' : 'serve', `--https=${st.mapping.httpsPort}`, 'off'], 15000);
    if (r.code !== 0) return { ok: false, error: r.out.trim().slice(0, 300) || 'Tailscale didn’t answer' };
    return { ok: true };
  }
}

module.exports = { Tailscale, parseServe, findBinary, FUNNEL_PORTS };
