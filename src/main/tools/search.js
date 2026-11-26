'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs/promises');
const path = require('path');
const { resolvePath, IGNORED_DIRS } = require('./fs');

let rgPath;
function findRg() {
  if (rgPath !== undefined) return rgPath;
  try {
    rgPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['rg'], { encoding: 'utf8' }).split('\n')[0].trim() || null;
  } catch { rgPath = null; }
  return rgPath;
}

function run(bin, args, { cwd, signal, maxBytes = 2_000_000 }) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, signal });
    let out = '', err = '', truncated = false;
    p.stdout.on('data', (d) => {
      if (out.length < maxBytes) out += d; else if (!truncated) { truncated = true; p.kill(); }
    });
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out, err, truncated }));
  });
}

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { const end = glob.indexOf('}', i); re += '(?:' + glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')'; i = end; }
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

async function* walkFiles(root, signal) {
  const stack = [root];
  while (stack.length) {
    if (signal?.aborted) return;
    const dir = stack.pop();
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!IGNORED_DIRS.has(e.name) && !e.name.startsWith('.')) stack.push(p); }
      else if (e.isFile()) yield p;
    }
  }
}

const glob = {
  name: 'glob',
  kind: 'read',
  description: 'Find files by glob pattern (e.g. "**/*.ts", "src/**/test_*.py"). Respects .gitignore. Returns paths sorted by modification time (newest first).',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern' },
      path: { type: 'string', description: 'Directory to search (default workspace)' },
    },
    required: ['pattern'],
  },
  summarize: (a) => a.pattern + (a.path ? ` in ${a.path}` : ''),
  async run(args, ctx) {
    const root = resolvePath(ctx, args.path || '.');
    let files = [];
    const rg = findRg();
    if (rg) {
      const r = await run(rg, ['--files', '--hidden', '-g', '!.git', '-g', args.pattern], { cwd: root, signal: ctx.signal });
      files = r.out.split('\n').filter(Boolean);
    } else {
      const re = globToRegex(args.pattern.includes('/') ? args.pattern : '**/' + args.pattern);
      for await (const f of walkFiles(root, ctx.signal)) {
        const r = path.relative(root, f).split(path.sep).join('/');
        if (re.test(r)) files.push(r);
        if (files.length > 5000) break;
      }
    }
    const withTimes = await Promise.all(files.slice(0, 5000).map(async (f) => {
      try { return [f, (await fs.stat(path.join(root, f))).mtimeMs]; } catch { return [f, 0]; }
    }));
    withTimes.sort((a, b) => b[1] - a[1]);
    const shown = withTimes.slice(0, 200).map((x) => x[0]);
    let content = shown.join('\n') || 'No files found.';
    if (files.length > 200) content += `\n\n[${files.length - 200} more results; narrow the pattern]`;
    return { content, meta: { count: files.length } };
  },
};

const grep = {
  name: 'grep',
  kind: 'read',
  description:
    'Search file contents with a regular expression (ripgrep syntax). output_mode: "files" (default, list matching files), "content" (matching lines with line numbers), "count". Use glob to filter files (e.g. "*.js").',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression' },
      path: { type: 'string', description: 'File or directory to search (default workspace)' },
      glob: { type: 'string', description: 'Glob filter for files, e.g. "*.{ts,tsx}"' },
      output_mode: { type: 'string', enum: ['files', 'content', 'count'] },
      case_insensitive: { type: 'boolean' },
      context: { type: 'integer', description: 'Lines of context around matches (content mode)' },
      max_results: { type: 'integer', description: 'Limit output entries (default 200)' },
    },
    required: ['pattern'],
  },
  summarize: (a) => `/${a.pattern}/` + (a.glob ? ` ${a.glob}` : '') + (a.path ? ` in ${a.path}` : ''),
  async run(args, ctx) {
    const target = resolvePath(ctx, args.path || '.');
    const mode = args.output_mode || 'files';
    const max = Math.max(1, Math.min(args.max_results || 200, 2000));
    const rg = findRg();
    let lines = [];
    if (rg) {
      const a = ['--color', 'never', '--hidden', '-g', '!.git', '--max-columns', '500', '--max-columns-preview'];
      if (args.case_insensitive) a.push('-i');
      if (args.glob) a.push('-g', args.glob);
      if (mode === 'files') a.push('-l');
      else if (mode === 'count') a.push('-c');
      else { a.push('-n'); if (args.context) a.push('-C', String(Math.min(args.context, 20))); }
      a.push('-e', args.pattern, '--', target);
      const r = await run(rg, a, { cwd: ctx.cwd, signal: ctx.signal });
      if (r.code === 2 && !r.out) throw new Error(r.err.trim() || 'ripgrep failed');
      lines = r.out.split('\n').filter(Boolean);
    } else {
      const re = new RegExp(args.pattern, args.case_insensitive ? 'i' : '');
      const globRe = args.glob ? globToRegex(args.glob.includes('/') ? args.glob : '**/' + args.glob) : null;
      const st = await fs.stat(target);
      const iter = st.isFile() ? [target] : walkFiles(target, ctx.signal);
      for await (const f of iter) {
        if (globRe && !globRe.test(path.relative(target, f).split(path.sep).join('/'))) continue;
        let text;
        try { const b = await fs.readFile(f); if (b.includes(0)) continue; text = b.toString('utf8'); } catch { continue; }
        const ls = text.split('\n');
        let c = 0;
        ls.forEach((l, i) => { if (re.test(l)) { c++; if (mode === 'content') lines.push(`${f}:${i + 1}:${l.slice(0, 500)}`); } });
        if (c && mode === 'files') lines.push(f);
        if (c && mode === 'count') lines.push(`${f}:${c}`);
        if (lines.length > max * 2) break;
      }
    }
    const relz = (l) => (l.startsWith(ctx.cwd + path.sep) ? l.slice(ctx.cwd.length + 1) : l);
    lines = lines.map(relz);
    let content = lines.slice(0, max).join('\n') || 'No matches found.';
    if (lines.length > max) content += `\n\n[${lines.length - max} more results truncated]`;
    return { content, meta: { count: lines.length } };
  },
};

module.exports = { glob, grep, globToRegex, findRg };
