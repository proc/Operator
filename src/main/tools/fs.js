'use strict';
const fs = require('fs/promises');
const path = require('path');
const { unifiedDiff } = require('../diff');
const documents = require('../documents');

const MAX_READ_LINES = 2000;
const MAX_LINE_LEN = 2000;

function resolvePath(ctx, p) {
  if (!p) throw new Error('path is required');
  if (p.startsWith('~/')) p = path.join(require('os').homedir(), p.slice(2));
  return path.resolve(ctx.cwd, p);
}

function rel(ctx, abs) {
  const r = path.relative(ctx.cwd, abs);
  return r && !r.startsWith('..') ? r : abs;
}

async function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

const readFile = {
  name: 'read_file',
  kind: 'read',
  description:
    'Read a file from the filesystem. Returns contents with line numbers (cat -n style). By default reads up to 2000 lines; use offset/limit for large files. Images (png/jpg/gif/webp) are returned visually. PDF, Word, Excel, PowerPoint and OpenDocument files are returned as their text. Always read a file before editing it.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path or path relative to the workspace' },
      offset: { type: 'integer', description: '1-based line number to start reading from' },
      limit: { type: 'integer', description: 'Max number of lines to read' },
    },
    required: ['path'],
  },
  summarize: (a) => a.path + (a.offset ? `:${a.offset}` : ''),
  async run(args, ctx) {
    const abs = resolvePath(ctx, args.path);
    const st = await fs.stat(abs);
    if (st.isDirectory()) throw new Error(`${args.path} is a directory. Use list_dir instead.`);
    const ext = path.extname(abs).toLowerCase();
    if (IMAGE_EXT[ext] && st.size < 5 * 1024 * 1024) {
      const b64 = (await fs.readFile(abs)).toString('base64');
      ctx.fileState.set(abs, st.mtimeMs);
      return { content: `Image ${rel(ctx, abs)} (${st.size} bytes)`, image: `data:${IMAGE_EXT[ext]};base64,${b64}` };
    }
    if (st.size > 20 * 1024 * 1024 && !args.limit) throw new Error(`File is ${(st.size / 1e6).toFixed(1)}MB; pass offset/limit or use grep.`);
    let buf = await fs.readFile(abs);
    let doc = null;
    if (documents.isDocument(abs) || documents.LEGACY[ext]) {
      // Documents are read as their text. They are not marked as read: edit_file can't change them.
      try { doc = documents.extractText(buf, ext); } catch (e) { return { content: `Could not read ${rel(ctx, abs)}: ${e.message}.`, isError: true }; }
      buf = Buffer.from(doc.text);
    } else {
      if (await isBinary(buf)) return { content: `Binary file ${rel(ctx, abs)} (${st.size} bytes) — not shown.` };
      ctx.fileState.set(abs, st.mtimeMs);
    }
    const lines = buf.toString('utf8').split('\n');
    const start = Math.max(1, args.offset || 1);
    const limit = Math.max(1, Math.min(args.limit || MAX_READ_LINES, 10000));
    const slice = lines.slice(start - 1, start - 1 + limit);
    const width = String(start + slice.length).length;
    let out = slice
      .map((l, i) => `${String(start + i).padStart(width)}\t${l.length > MAX_LINE_LEN ? l.slice(0, MAX_LINE_LEN) + '… [line truncated]' : l}`)
      .join('\n');
    if (!buf.length) out = '<file is empty>';
    const remaining = lines.length - (start - 1 + slice.length);
    if (remaining > 0) out += `\n\n[${remaining} more lines; continue with offset=${start + slice.length}]`;
    if (doc) out = `[Text extracted from ${doc.kind.toUpperCase()} file ${rel(ctx, abs)}; layout and images are not shown]\n${out}`;
    return { content: out, meta: { lines: slice.length, total: lines.length } };
  },
};

async function checkFresh(ctx, abs) {
  let st;
  try { st = await fs.stat(abs); } catch { return null; }
  const seen = ctx.fileState.get(abs);
  if (seen == null) throw new Error(`You must read ${rel(ctx, abs)} with read_file before modifying it.`);
  if (st.mtimeMs > seen + 1) throw new Error(`${rel(ctx, abs)} was modified since you last read it. Read it again before editing.`);
  return st;
}

async function writeAtomic(abs, content) {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  let mode;
  try { mode = (await fs.stat(abs)).mode; } catch {}
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, content, mode ? { mode } : undefined);
  await fs.rename(tmp, abs);
}

const writeFile = {
  name: 'write_file',
  kind: 'edit',
  description:
    'Create or overwrite a file with the given content. Parent directories are created. If the file exists you must have read it first. Prefer edit_file for modifying existing files. For large files (more than a few hundred lines), write the first part, then call again with append=true for each further part so no single call is too long.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path or path relative to the workspace' },
      content: { type: 'string', description: 'File content (or the chunk to append)' },
      append: { type: 'boolean', description: 'Append content to the end of the file instead of overwriting' },
    },
    required: ['path', 'content'],
  },
  summarize: (a) => a.path + (a.append ? ' (append)' : ''),
  async preview(args, ctx) {
    const abs = resolvePath(ctx, args.path);
    let old = '';
    try { old = await fs.readFile(abs, 'utf8'); } catch {}
    return unifiedDiff(old, (args.append ? old : '') + String(args.content ?? ''), { path: rel(ctx, abs) });
  },
  async run(args, ctx) {
    const abs = resolvePath(ctx, args.path);
    const existed = await checkFresh(ctx, abs);
    let old = '';
    if (existed) old = await fs.readFile(abs, 'utf8');
    const content = (args.append ? old : '') + String(args.content ?? '');
    await writeAtomic(abs, content);
    ctx.fileState.set(abs, (await fs.stat(abs)).mtimeMs);
    const d = unifiedDiff(old, content, { path: rel(ctx, abs) });
    ctx.trackChange && ctx.trackChange(abs, existed ? old : null, d);
    return {
      content: args.append && existed ? `Appended to ${rel(ctx, abs)} (now ${content.split('\n').length} lines)` : existed ? `Updated ${rel(ctx, abs)} (+${d.added} -${d.removed})` : `Created ${rel(ctx, abs)} (${content.split('\n').length} lines)`,
      meta: { diff: d.text, added: d.added, removed: d.removed, path: rel(ctx, abs) },
    };
  },
};

function applyEdit(text, oldStr, newStr, replaceAll) {
  if (oldStr === newStr) throw new Error('old_string and new_string are identical.');
  if (oldStr === '') throw new Error('old_string must not be empty (use write_file to create files).');
  let count = text.split(oldStr).length - 1;
  let o = oldStr, n = newStr;
  if (count === 0) {
    // Tolerate CRLF files when the model sends LF.
    if (text.includes('\r\n') && !oldStr.includes('\r\n')) {
      o = oldStr.replace(/\n/g, '\r\n');
      n = newStr.replace(/\n/g, '\r\n');
      count = text.split(o).length - 1;
    }
    if (count === 0) {
      const fz = fuzzyEdit(text, oldStr, newStr);
      if (fz) return fz;
      const trimmed = oldStr.trim();
      const hint = trimmed && text.includes(trimmed) ? ' (whitespace/indentation differs — check exact leading spaces)' : '';
      throw new Error(`old_string not found in file${hint}. Read the file again and copy the text exactly.`);
    }
  }
  if (count > 1 && !replaceAll) throw new Error(`old_string occurs ${count} times. Provide more surrounding context to make it unique, or set replace_all=true.`);
  return { text: replaceAll ? text.split(o).join(n) : text.replace(o, () => n), count: replaceAll ? count : 1 };
}

const normQuotes = (l) => l.replace(/[\u2018\u2019\u201b\u2032]/g, "'").replace(/[\u201c\u201d\u201f\u2033]/g, '"').replace(/[\u00a0\u2007\u202f]/g, ' ').replace(/[\u2013\u2014]/g, '-');
const LINE_NO = /^\s*\d+(?:\t|→|│| \| |: )/;
const MATCHERS = [
  [(l) => l, null],
  [(l) => l.trimEnd(), 'ignoring trailing whitespace'],
  [(l) => normQuotes(l).trimEnd(), 'normalizing quotes and special spaces'],
  [(l) => normQuotes(l).trim().replace(/[ \t]+/g, ' '), 'ignoring indentation'],
];

/**
 * Self-healing edit: when old_string doesn't match exactly, try progressively looser
 * line-by-line matches. Only a single unambiguous match is applied; new_string is
 * re-indented to the file's indentation. Returns {text, count, note} or null.
 */
function fuzzyEdit(text, oldStr, newStr) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let oLines = oldStr.replace(/\r\n/g, '\n').split('\n');
  let nLines = newStr.replace(/\r\n/g, '\n').split('\n');
  const notes = [];
  const nonEmpty = oLines.filter((l) => l.trim());
  if (!nonEmpty.length) return null;
  // Line-number prefixes copied from read_file output ("  12\tcode").
  if (nonEmpty.every((l) => LINE_NO.test(l))) {
    oLines = oLines.map((l) => l.replace(LINE_NO, ''));
    nLines = nLines.map((l) => l.replace(LINE_NO, ''));
    notes.push('stripping line numbers copied from read_file');
  }
  if (oLines.length > 1 && oLines[oLines.length - 1] === '') { oLines.pop(); if (nLines[nLines.length - 1] === '') nLines.pop(); }
  for (const [f, label] of MATCHERS) {
    if (!label && !notes.length) continue; // plain match already failed
    const target = oLines.map(f);
    const hits = [];
    for (let i = 0; i + target.length <= lines.length && hits.length < 2; i++) {
      let ok = true;
      for (let j = 0; j < target.length; j++) if (f(lines[i + j]) !== target[j]) { ok = false; break; }
      if (ok) hits.push(i);
    }
    if (!hits.length) continue;
    if (hits.length > 1) throw new Error(`old_string does not match exactly, and matches ${label ? label : 'after stripping line numbers'} in more than one place. Read the file again and copy the exact text with more surrounding context.`);
    const at = hits[0];
    // Re-indent: map each indent the model used onto the file's indent for the same line.
    const ind = (l) => l.match(/^[ \t]*/)[0];
    const map = new Map();
    oLines.forEach((l, j) => { if (l.trim() && !map.has(ind(l))) map.set(ind(l), ind(lines[at + j])); });
    if ([...map].some(([m, f]) => m !== f)) {
      const k = oLines.findIndex((l) => l.trim());
      const modelIndent = ind(oLines[k]), fileIndent = ind(lines[at + k]);
      nLines = nLines.map((l) => {
        if (!l.trim()) return l;
        const i = ind(l);
        if (map.has(i)) return map.get(i) + l.slice(i.length);
        return i.startsWith(modelIndent) ? fileIndent + l.slice(modelIndent.length) : l;
      });
    }
    lines.splice(at, oLines.length, ...nLines);
    if (label) notes.push(label);
    return { text: lines.join(eol), count: 1, note: `matched after ${notes.join(' and ')}` };
  }
  return null;
}

const editFile = {
  name: 'edit_file',
  kind: 'edit',
  description:
    'Replace an exact string in a file. old_string must match the file exactly (including whitespace) and be unique unless replace_all is true. Read the file first. For multiple edits to one file, pass `edits` as an array of {old_string,new_string,replace_all} applied in order.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_string: { type: 'string', description: 'Exact text to replace' },
      new_string: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence' },
      edits: {
        type: 'array',
        description: 'Optional batch of edits, applied sequentially',
        items: {
          type: 'object',
          properties: { old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } },
          required: ['old_string', 'new_string'],
        },
      },
    },
    required: ['path'],
  },
  summarize: (a) => a.path,
  _edits(args) {
    const edits = Array.isArray(args.edits) && args.edits.length ? args.edits : [{ old_string: args.old_string, new_string: args.new_string, replace_all: args.replace_all }];
    if (edits.some((e) => typeof e.old_string !== 'string' || typeof e.new_string !== 'string')) throw new Error('old_string and new_string are required.');
    return edits;
  },
  async preview(args, ctx) {
    const abs = resolvePath(ctx, args.path);
    const old = await fs.readFile(abs, 'utf8');
    let text = old;
    for (const e of this._edits(args)) text = applyEdit(text, e.old_string, e.new_string, e.replace_all).text;
    return unifiedDiff(old, text, { path: rel(ctx, abs) });
  },
  async run(args, ctx) {
    const abs = resolvePath(ctx, args.path);
    const st = await checkFresh(ctx, abs);
    if (!st) throw new Error(`File not found: ${args.path}. Use write_file to create it.`);
    const old = await fs.readFile(abs, 'utf8');
    let text = old;
    let total = 0;
    const notes = [];
    for (const e of this._edits(args)) {
      const r = applyEdit(text, e.old_string, e.new_string, e.replace_all);
      text = r.text;
      total += r.count;
      if (r.note) notes.push(r.note);
    }
    await writeAtomic(abs, text);
    ctx.fileState.set(abs, (await fs.stat(abs)).mtimeMs);
    const d = unifiedDiff(old, text, { path: rel(ctx, abs) });
    ctx.trackChange && ctx.trackChange(abs, old, d);
    return {
      content: `Edited ${rel(ctx, abs)}: ${total} replacement(s) (+${d.added} -${d.removed})${notes.length ? `. Note: old_string did not match exactly; ${[...new Set(notes)].join('; ')}. Check the diff, and copy text exactly next time.` : ''}`,
      meta: { diff: d.text, added: d.added, removed: d.removed, path: rel(ctx, abs), ...(notes.length ? { fuzzy: [...new Set(notes)] } : {}) },
    };
  },
};

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv', 'target', '.cache', '.DS_Store']);

const listDir = {
  name: 'list_dir',
  kind: 'read',
  description: 'List files and directories at a path (non-recursive by default; depth up to 3). Common heavy dirs like node_modules and .git are summarized.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory path (default: workspace root)' },
      depth: { type: 'integer', description: 'Recursion depth 1-3 (default 1)' },
    },
  },
  summarize: (a) => a.path || '.',
  async run(args, ctx) {
    const abs = resolvePath(ctx, args.path || '.');
    const depth = Math.max(1, Math.min(3, args.depth || 1));
    const out = [];
    let count = 0;
    async function walk(dir, d, prefix) {
      let entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
      for (const e of entries) {
        if (++count > 1000) { if (count === 1001) out.push(`${prefix}… (truncated)`); return; }
        const isDir = e.isDirectory();
        if (isDir && IGNORED_DIRS.has(e.name)) { out.push(`${prefix}${e.name}/ (skipped)`); continue; }
        out.push(`${prefix}${e.name}${isDir ? '/' : e.isSymbolicLink() ? '@' : ''}`);
        if (isDir && d < depth) await walk(path.join(dir, e.name), d + 1, prefix + '  ');
      }
    }
    await walk(abs, 1, '');
    return { content: `${abs}\n` + (out.join('\n') || '(empty)') };
  },
};

module.exports = { readFile, writeFile, editFile, listDir, applyEdit, resolvePath, IGNORED_DIRS };
