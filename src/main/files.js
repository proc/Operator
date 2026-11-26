'use strict';
// File links in replies: check which paths exist, read a file for the viewer, and open a file in
// the user's editor at a line. Paths are relative to the session's folder (or absolute, or ~/).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MAX_TEXT = 4 * 1024 * 1024; // the viewer shows up to 4 MB of text
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp' };
const MAX_IMAGE = 15 * 1024 * 1024;

/** Editors Operator knows how to open at a line. `{file}` and `{line}` are filled in. */
const EDITORS = {
  vscode: { label: 'Visual Studio Code', cmd: 'code', args: ['-g', '{file}:{line}'], mac: 'Visual Studio Code' },
  cursor: { label: 'Cursor', cmd: 'cursor', args: ['-g', '{file}:{line}'], mac: 'Cursor' },
  zed: { label: 'Zed', cmd: 'zed', args: ['{file}:{line}'], mac: 'Zed' },
  sublime: { label: 'Sublime Text', cmd: 'subl', args: ['{file}:{line}'], mac: 'Sublime Text' },
  webstorm: { label: 'WebStorm', cmd: 'webstorm', args: ['--line', '{line}', '{file}'], mac: 'WebStorm' },
};

/** Resolve a link path against the session folder. */
function resolvePath(cwd, p) {
  let s = String(p || '').trim();
  if (/^file:\/\//i.test(s)) { try { s = decodeURIComponent(new URL(s).pathname); } catch {} if (process.platform === 'win32') s = s.replace(/^\/([A-Za-z]:)/, '$1'); }
  if (s === '~' || s.startsWith('~/')) s = path.join(os.homedir(), s.slice(1));
  return path.resolve(cwd || os.homedir(), s);
}

/** Which of these paths exist: [{ path, abs, exists, dir }]. */
function statPaths(cwd, paths) {
  return (paths || []).slice(0, 300).map((p) => {
    const abs = resolvePath(cwd, p);
    try { const st = fs.statSync(abs); return { path: p, abs, exists: true, dir: st.isDirectory() }; } catch { return { path: p, abs, exists: false, dir: false }; }
  });
}

/** A file for the viewer: { abs, rel, size, text?, image?, binary?, truncated? }. */
function readForViewer(cwd, p) {
  const abs = resolvePath(cwd, p);
  let st;
  try { st = fs.statSync(abs); } catch { throw new Error(`File not found: ${p}`); }
  if (st.isDirectory()) return { abs, rel: relTo(cwd, abs), dir: true, entries: fs.readdirSync(abs, { withFileTypes: true }).slice(0, 500).map((d) => (d.isDirectory() ? d.name + '/' : d.name)).sort() };
  const out = { abs, rel: relTo(cwd, abs), size: st.size, mtime: st.mtimeMs };
  const ext = path.extname(abs).toLowerCase();
  if (IMAGE_TYPES[ext]) {
    if (st.size > MAX_IMAGE) return { ...out, binary: true };
    return { ...out, image: `data:${IMAGE_TYPES[ext]};base64,${fs.readFileSync(abs).toString('base64')}` };
  }
  const fd = fs.openSync(abs, 'r');
  try {
    const n = Math.min(st.size, MAX_TEXT);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, 0);
    if (buf.subarray(0, 8000).includes(0)) return { ...out, binary: true };
    return { ...out, text: buf.toString('utf8'), truncated: st.size > MAX_TEXT };
  } finally { fs.closeSync(fd); }
}

function relTo(cwd, abs) {
  if (!cwd) return abs;
  const r = path.relative(cwd, abs);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : abs;
}

/** Fill {file}/{line} in an editor's arguments. */
function editorArgs(args, file, line) {
  return args.map((a) => a.replace(/\{file\}/g, file).replace(/\{line\}/g, String(line || 1)));
}

/** Split a custom command like `code -g {file}:{line}` (quotes allowed). */
function splitCommand(s) {
  const out = [];
  let cur = '', q = null;
  for (const c of String(s || '')) {
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

const run = (cmd, args) => new Promise((resolve, reject) => {
  // Windows editor launchers are often .cmd scripts, which need a shell (and quoted arguments).
  const shell = process.platform === 'win32' && !/\.exe$/i.test(cmd);
  if (shell) args = args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a));
  const p = spawn(cmd, args, { stdio: 'ignore', detached: true, shell });
  p.once('error', reject);
  p.once('spawn', () => { p.unref(); resolve(); });
});

/**
 * Open a file in the user's editor at a line.
 * editor: 'system' | a key of EDITORS | 'custom' (with command, e.g. "nvim-qt +{line} {file}").
 * Falls back to the system app when the editor's command isn't installed. Resolves with how it opened.
 */
async function openInEditor({ cwd, file, line, editor = 'system', command = '', openPath }) {
  const abs = resolvePath(cwd, file);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${file}`);
  const system = async () => { const err = await openPath(abs); if (err) throw new Error(err); return 'system'; };
  if (editor === 'custom') {
    const parts = splitCommand(command);
    if (!parts.length) return system();
    const args = editorArgs(parts.slice(1), abs, line);
    if (!parts.slice(1).some((a) => a.includes('{file}'))) args.push(abs);
    await run(parts[0], args);
    return 'custom';
  }
  const e = EDITORS[editor];
  if (!e) return system();
  try { await run(e.cmd, editorArgs(e.args, abs, line)); return editor; } catch {}
  // Command-line launcher not installed: on macOS open the app itself (without the line).
  if (process.platform === 'darwin' && e.mac) { try { await run('open', ['-a', e.mac, abs]); return editor; } catch {} }
  return system();
}

module.exports = { resolvePath, statPaths, readForViewer, openInEditor, editorArgs, splitCommand, EDITORS };
