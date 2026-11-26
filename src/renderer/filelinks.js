// File links in replies, like Claude Code: [app.js:42](src/app.js:42) and `src/app.js:42` open
// the file at that line in a viewer; ⌘/Ctrl-click opens it in the user's editor.
import { h, icon, add, fill } from './util.js';
import { renderCodeView } from './transcript.js';
import { parseFileHref } from './markdown.js';

// Inline code that looks like a path: has a folder or an extension, optional :line.
const PATH_LIKE = /^(?:~\/|\/|\.{1,2}\/|[A-Za-z]:[\\/])?[\w@.+-]+(?:[\\/][\w@.+ -]+)*(?:\.[A-Za-z0-9]{1,12}|\/)(?::\d+(?:-\d+)?)?$/;
const looksLikePath = (t) => t.length < 260 && PATH_LIKE.test(t) && (t.includes('/') || /\.[A-Za-z0-9]{1,12}(?::\d+(?:-\d+)?)?$/.test(t)) && !/^\d+(\.\d+)+$/.test(t) && !/^(e\.g|i\.e|etc)\.?$/i.test(t);

/**
 * After a reply renders: check its file links against the disk (missing ones are marked), and turn
 * inline code naming an existing file into a link. `cwd` is the session's folder.
 */
export async function linkifyFiles(root, cwd, api) {
  if (!root || !cwd) return;
  const links = [...root.querySelectorAll('a.file-link:not([data-checked])')];
  const codes = [...root.querySelectorAll('code.inline')].filter((c) => !c.closest('a') && looksLikePath(c.textContent.trim())).slice(0, 100);
  if (!links.length && !codes.length) return;
  const parsed = new Map(codes.map((c) => [c, parseFileHref(c.textContent.trim())]));
  const paths = [...new Set([...links.map((a) => a.dataset.file), ...[...parsed.values()].filter(Boolean).map((f) => f.path)])];
  let stats;
  try { stats = await api.files.stat(cwd, paths); } catch { return; }
  const exists = new Map(stats.map((s) => [s.path, s]));
  for (const a of links) {
    a.dataset.checked = '1';
    const s = exists.get(a.dataset.file);
    if (!s?.exists) { a.classList.add('missing'); a.title = `${a.dataset.file} wasn’t found in ${cwd}`; }
    else if (s.dir) a.classList.add('dir');
  }
  for (const [c, f] of parsed) {
    const s = f && exists.get(f.path);
    if (!s?.exists || !c.isConnected) continue;
    const a = h('a.file-link.code' + (s.dir ? '.dir' : ''), { href: '#', 'data-file': f.path, 'data-checked': '1', title: `${f.path}${f.line ? `:${f.line}` : ''} — click to view, ⌘-click to open in your editor` });
    if (f.line) a.dataset.line = String(f.line);
    if (f.end) a.dataset.end = String(f.end);
    c.replaceWith(a);
    a.append(c);
  }
}

const EDITOR_NAMES = { system: 'Open', vscode: 'Open in VS Code', cursor: 'Open in Cursor', zed: 'Open in Zed', sublime: 'Open in Sublime Text', webstorm: 'Open in WebStorm', custom: 'Open in editor' };

/**
 * The file viewer: the file with line numbers, scrolled to `line` with `line`–`end` highlighted.
 * o: { api, toast, cwd, path, line, end, editor, isWeb, isMac }
 */
export async function showFile(o) {
  const { api, toast, cwd } = o;
  document.querySelector('.file-view')?.closest('.modal-backdrop')?.remove();
  const body = h('div.fd-body.fv-body');
  const title = h('div.fd-title');
  const actions = h('div.fd-actions');
  const close = () => { document.removeEventListener('keydown', onKey, true); back.remove(); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o' && !o.isWeb) { e.preventDefault(); e.stopPropagation(); openInEditor(); }
  };
  const back = h('div.modal-backdrop', { on: { mousedown: (e) => { if (e.target === back) close(); } } },
    h('div.modal.file-diff.file-view',
      h('div.modal-head', title, actions, h('button.btn.btn-icon', { title: 'Close (Esc)', on: { click: close } }, icon('x'))),
      body));
  const openInEditor = async () => {
    try { await api.files.open(cwd, o.path, o.line); } catch (e) { toast(e.message, true); }
  };
  document.addEventListener('keydown', onKey, true);
  add(document.getElementById('modal-root'), back);
  fill(body, h('div.insp-empty', { style: { padding: '18px' } }, 'Loading…'));

  let f;
  try { f = await api.files.read(cwd, o.path); } catch (e) { fill(title, h('h2', o.path)); fill(body, h('div.insp-empty', { style: { padding: '18px' } }, e.message)); return; }
  if (!back.isConnected) return;
  const rel = f.rel || o.path;
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
  const loc = o.line ? `:${o.line}${o.end ? `–${o.end}` : ''}` : '';
  fill(title, h('h2', { title: f.abs }, h('span.fd-dir', dir), rel.slice(dir.length), loc ? h('span.fv-loc', loc) : null),
    f.size != null ? h('span.fd-stat', h('span.fv-size', fmtSize(f.size))) : null);
  fill(actions,
    h('button.btn.btn-sm.btn-ghost', { title: 'Copy the path', on: { click: () => { navigator.clipboard.writeText(rel + (o.line ? `:${o.line}` : '')); toast('Path copied'); } } }, icon('copy'), 'Copy path'),
    o.isWeb ? null : h('button.btn.btn-sm.btn-ghost', { on: { click: () => api.files.reveal(cwd, o.path) } }, icon('folder'), o.isMac ? 'Show in Finder' : 'Show in folder'),
    o.isWeb ? null : h('button.btn.btn-sm', { title: `${EDITOR_NAMES[o.editor] || 'Open'} (${o.isMac ? '⌘' : 'Ctrl+'}O)`, on: { click: openInEditor } }, EDITOR_NAMES[o.editor] || 'Open'));

  if (f.dir) {
    fill(body, h('div.fv-dir', (f.entries || []).map((name) => {
      const p = (rel.endsWith('/') ? rel : rel + '/') + name;
      return h('a.file-link.fv-entry' + (name.endsWith('/') ? '.dir' : ''), { href: '#', 'data-file': p, 'data-checked': '1' }, icon(name.endsWith('/') ? 'folder' : 'file'), name);
    })));
    return;
  }
  if (f.image) { fill(body, h('div.fv-image', h('img', { src: f.image, alt: rel }))); return; }
  if (f.binary) { fill(body, h('div.insp-empty', { style: { padding: '18px' } }, 'This is a binary file, so it can’t be shown here.', o.isWeb ? null : ' Open it in its app instead.')); return; }
  const lines = f.text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const view = renderCodeView(lines.map((l, i) => `${i + 1}\t${l}`).join('\n'), rel) || h('pre.out', f.text);
  fill(body, view, f.truncated ? h('div.ln.hunk', `… the file is ${fmtSize(f.size)}; only the start is shown`) : null);
  // Jump to the line and highlight the range.
  if (o.line) {
    const rows = view.querySelectorAll('.ln');
    const from = Math.max(1, o.line), to = Math.max(from, o.end || o.line);
    for (let n = from; n <= Math.min(to, rows.length); n++) rows[n - 1]?.classList.add('fv-hl');
    const target = rows[from - 1];
    if (target) requestAnimationFrame(() => { body.scrollTop = Math.max(0, target.offsetTop - body.clientHeight / 3); });
    else toast(`${rel} has only ${rows.length} lines`);
  }
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
