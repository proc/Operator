'use strict';
// "Sign in with Anthropic": browser sign-in to an Anthropic API account (Claude Platform) through
// the official `ant` CLI, stored as its own `ant` profile so it doesn't touch the user's default
// one. The Anthropic SDK then loads that profile (and refreshes its tokens) by name.
// This is an API account billed per use - not a claude.ai Pro/Max subscription.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const PROFILE = 'operator';
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

function configDir() {
  if (process.env.ANTHROPIC_CONFIG_DIR) return process.env.ANTHROPIC_CONFIG_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Anthropic');
  return path.join(os.homedir(), '.config', 'anthropic');
}

/** Path to the `ant` CLI, or null. Apps launched from the Finder get a short PATH, so check the usual spots. */
function findAnt() {
  if (process.env.OPERATOR_ANT_BIN) return fs.existsSync(process.env.OPERATOR_ANT_BIN) ? process.env.OPERATOR_ANT_BIN : null;
  const exe = process.platform === 'win32' ? 'ant.exe' : 'ant';
  const dirs = [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), 'go', 'bin'), path.join(os.homedir(), '.local', 'bin')];
  for (const d of dirs) { if (!d) continue; const p = path.join(d, exe); try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {} }
  return null;
}

/** Account details of a profile's sign-in, never its tokens. */
function status(profile = PROFILE) {
  const ant = findAnt();
  let creds = null;
  try { creds = JSON.parse(fs.readFileSync(path.join(configDir(), 'credentials', `${profile}.json`), 'utf8')); } catch {}
  const signedIn = !!(creds && (creds.refresh_token || creds.access_token));
  const expiresAt = creds?.expires_at ? creds.expires_at * (creds.expires_at < 1e12 ? 1000 : 1) : null;
  return {
    antInstalled: !!ant,
    profile,
    signedIn,
    // Access tokens are short-lived and refreshed automatically; without a refresh token an
    // expired sign-in has to be redone.
    needsSignIn: signedIn && !creds.refresh_token && expiresAt != null && expiresAt < Date.now(),
    email: creds?.account_email || '',
    organization: creds?.organization_name || '',
    workspace: creds?.workspace_name || '',
  };
}

// Environment for `ant`: drop credentials that would outrank the profile.
function antEnv() {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.ANTHROPIC_PROFILE;
  return env;
}

let current = null; // the running login, so it can be cancelled

/** Opens the browser sign-in and waits for it. Resolves with status() once signed in. */
function login(profile = PROFILE, { timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  const ant = findAnt();
  if (!ant) return Promise.reject(new Error('Sign in with Anthropic needs the Anthropic CLI (ant). Install it with: brew install anthropics/tap/ant'));
  cancel();
  return new Promise((resolve, reject) => {
    const child = spawn(ant, ['--profile', profile, 'auth', 'login', '--timeout', `${Math.round(timeoutMs / 1000)}s`], { env: antEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    current = child;
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs + 10000);
    child.on('error', (e) => { clearTimeout(timer); current = null; reject(new Error(`Couldn't start ant: ${e.message}`)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const cancelled = child.cancelled;
      if (current === child) current = null;
      const st = status(profile);
      if (code === 0 && st.signedIn) return resolve(st);
      if (cancelled) return reject(new Error('Sign-in cancelled.'));
      const last = out.trim().split('\n').filter(Boolean).slice(-2).join(' ').replace(/sk-ant-\S+/g, '[redacted]');
      reject(new Error(`Sign-in didn't complete${signal ? ' (stopped)' : ''}.${last ? ` ${last}` : ''}`));
    });
  });
}

function cancel() {
  if (current) { current.cancelled = true; try { current.kill(); } catch {} current = null; }
}

/** Revokes and removes this profile's credentials (other ant profiles are untouched). */
function logout(profile = PROFILE) {
  const ant = findAnt();
  if (ant) { try { execFileSync(ant, ['--profile', profile, 'auth', 'logout'], { env: antEnv(), stdio: 'ignore', timeout: 20000 }); } catch {} }
  // If ant couldn't remove it, make sure Operator no longer uses it.
  try { fs.rmSync(path.join(configDir(), 'credentials', `${profile}.json`), { force: true }); } catch {}
  return status(profile);
}

module.exports = { PROFILE, status, login, cancel, logout, findAnt, configDir };
