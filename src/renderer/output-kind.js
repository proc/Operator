// What a shell command's output is, so it can be shown highlighted: a diff (git diff, diff -u),
// JSON, a source file printed by cat/head/tail/sed -n, or grep/rg matches. Anything else stays
// plain text. No DOM here, so it can be tested on its own.

const TRAILER = /\n\n(Exit code: -?\w+|Command timed out after [^\n]*|Command was interrupted by the user\.)\s*$/;

/** Split the bash tool's result into the command's output and the status line Operator adds. */
export function splitTrailer(text) {
  const s = String(text ?? '');
  const m = s.match(TRAILER);
  if (!m) return { body: s, trailer: '', exit: null };
  const code = /^Exit code: (-?\d+)/.exec(m[1]);
  return { body: s.slice(0, m.index), trailer: m[1], exit: code ? Number(code[1]) : null };
}

const VIEWERS = new Set(['cat', 'head', 'tail', 'bat', 'batcat', 'less', 'more']);

/** The one file a simple "print a file" command shows, or null. */
export function printedFile(command) {
  let c = String(command || '').trim();
  c = c.replace(/^(?:cd\s+\S+\s*&&\s*)+/, ''); // cd dir && cat file
  c = c.replace(/\s+2>\s*\/dev\/null\s*$/, '').replace(/\s*\|\s*(head|tail)(\s+-n?\s*\d+|\s+-\d+)?\s*$/, '');
  if (/[|;&<>`$(]/.test(c.replace(/'[^']*'|"[^"]*"/g, ''))) return null; // pipelines, redirects, substitutions
  const words = c.match(/'[^']*'|"[^"]*"|\S+/g) || [];
  const bin = words[0];
  const unq = (w) => w.replace(/^(['"])(.*)\1$/, '$2');
  let rest = words.slice(1);
  if (bin === 'sed') {
    // sed -n '10,40p' file
    if (rest[0] !== '-n' || !/^['"]?\d+(,\d+)?p['"]?$/.test(rest[1] || '') || rest.length !== 3) return null;
    return unq(rest[2]);
  }
  if (!VIEWERS.has(bin)) return null;
  const files = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (/^-[nc]$/.test(w) || /^--(lines|bytes|line-range|language|style)$/.test(w)) { i++; continue; } // takes a value
    if (w.startsWith('-')) { if (bin === 'cat' && /n|b|A|v|e|t/.test(w)) return null; continue; } // cat -n numbers lines
    files.push(unq(w));
  }
  return files.length === 1 && /\.[A-Za-z0-9]{1,12}$|(^|\/)(Dockerfile|Makefile|Gemfile|Rakefile)$/.test(files[0]) ? files[0] : null;
}

const looksLikeDiff = (body) => /^(diff --git |--- \S|Index: )/m.test(body.slice(0, 4000)) && /^@@ /m.test(body);

function looksLikeJson(body) {
  const t = body.trim();
  if (t.length < 2 || t.length > 500000 || !/^[[{]/.test(t) || !/[\]}]$/.test(t)) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

/**
 * How to show a command's output: { kind: 'diff' } | { kind: 'json' } | { kind: 'code', path } |
 * { kind: 'grep' } | null (plain).
 */
export function outputKind(command, body) {
  const b = String(body || '');
  if (!b.trim() || b.trim() === '(no output)') return null;
  const cmd = String(command || '').trim();
  if (/\bgit\s+(-\S+\s+)*(diff|show|stash\s+show\s+-p|log\s+(.*\s)?-p\b|format-patch\s+--stdout)|\bdiff\s+(-\S*u|--unified)/.test(cmd) || looksLikeDiff(b)) {
    if (/^@@ /m.test(b) || /^[-+]/m.test(b)) return { kind: 'diff' };
  }
  if (looksLikeJson(b)) return { kind: 'json' };
  const file = printedFile(cmd);
  if (file) return { kind: 'code', path: file };
  if (/^(cd\s+\S+\s*&&\s*)?(rg|grep|git\s+grep|ag)\b/.test(cmd) && /^[^\s:][^:\n]*:\d+[:-]/m.test(b)) return { kind: 'grep' };
  return null;
}

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/** A unified diff (possibly several files) as HTML lines with add/del/hunk/meta classes. */
export function diffHtml(text) {
  let inHunk = false;
  return String(text).split('\n').map((line) => {
    let cls = '';
    if (/^diff --git |^index [0-9a-f]|^(new|deleted) file mode|^similarity index|^rename (from|to) |^Binary files /.test(line)) { cls = 'dmeta'; inHunk = false; }
    else if (/^(---|\+\+\+) /.test(line) && !inHunk) cls = 'dfile';
    else if (line.startsWith('@@')) { cls = 'dhunk'; inHunk = true; }
    else if (/^commit [0-9a-f]{7,}/.test(line)) { cls = 'dcommit'; inHunk = false; }
    else if (inHunk && line.startsWith('+')) cls = 'dadd';
    else if (inHunk && line.startsWith('-')) cls = 'ddel';
    return cls ? `<span class="${cls}">${esc(line)}</span>` : esc(line);
  }).join('\n');
}
