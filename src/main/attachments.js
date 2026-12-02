'use strict';
// Attachments: files, images and folders added to a message.
const fs = require('fs/promises');
const path = require('path');
const documents = require('./documents');

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_TEXT = 256 * 1024; // inline text files up to this size; larger ones are referenced by path
const MAX_TOTAL_TEXT = 600 * 1024;

const isBinary = (buf) => { const n = Math.min(buf.length, 8000); for (let i = 0; i < n; i++) if (buf[i] === 0) return true; return false; };

/** Describe paths for the composer: kind, size, and image data. */
async function resolve(paths) {
  const out = [];
  for (const p of paths) {
    try {
      const st = await fs.stat(p);
      const name = path.basename(p);
      if (st.isDirectory()) { out.push({ kind: 'folder', path: p, name }); continue; }
      const mime = IMAGE_TYPES[path.extname(p).toLowerCase()];
      if (mime && st.size <= MAX_IMAGE) {
        out.push({ kind: 'image', path: p, name, size: st.size, url: `data:${mime};base64,${(await fs.readFile(p)).toString('base64')}` });
        continue;
      }
      out.push({ kind: 'file', path: p, name, size: st.size });
    } catch (e) {
      out.push({ kind: 'error', path: p, name: path.basename(p), error: e.message });
    }
  }
  return out;
}

async function listing(dir, max = 200) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
  const lines = entries.slice(0, max).map((e) => (e.isDirectory() ? e.name + '/' : e.name));
  if (entries.length > max) lines.push(`… ${entries.length - max} more`);
  return lines.join('\n');
}

/**
 * Turn typed text + attachments into message content (string or content parts).
 * Reads files fresh at send time. Returns { content, readFiles: [{path, mtimeMs}] }.
 */
async function expand(text, attachments = [], { cwd } = {}) {
  const blocks = [];
  const images = [];
  const readFiles = [];
  let budget = MAX_TOTAL_TEXT;
  const show = (p) => { const r = cwd && path.relative(cwd, p); return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : p; };
  for (const a of attachments) {
    if (a.kind === 'image' && a.url) { images.push(a.url); continue; }
    if (a.kind === 'folder') {
      let list = '';
      try { list = await listing(a.path); } catch (e) { list = `(could not list: ${e.message})`; }
      blocks.push(`<folder path="${show(a.path)}">\nThe user attached this folder. Top-level contents:\n${list}\nUse list_dir, glob, grep and read_file to explore it.\n</folder>`);
      continue;
    }
    if (a.kind === 'file') {
      try {
        const st = await fs.stat(a.path);
        if (documents.isDocument(a.path)) {
          // PDF and Office files: include their text, or point at read_file when it is long.
          let text;
          try { text = documents.extractText(await fs.readFile(a.path), path.extname(a.path)).text; } catch (e) { blocks.push(`<file path="${show(a.path)}">\n(Could not read this document: ${e.message}.)\n</file>`); continue; }
          if (text.length > MAX_TEXT || text.length > budget) {
            blocks.push(`<file path="${show(a.path)}" size="${st.size}">\n(A long document: ${text.split('\n').length} lines of text. Read it with read_file using offset/limit.)\n</file>`);
            continue;
          }
          budget -= text.length;
          blocks.push(`<file path="${show(a.path)}" note="text extracted from the document">\n${text}\n</file>`);
          continue;
        }
        if (st.size > MAX_TEXT || st.size > budget) {
          blocks.push(`<file path="${show(a.path)}" size="${st.size}">\n(File too large to include inline. Read it with read_file using offset/limit, or grep.)\n</file>`);
          continue;
        }
        const buf = await fs.readFile(a.path);
        if (isBinary(buf)) {
          blocks.push(`<file path="${show(a.path)}" size="${st.size}">\n(Binary file — not included. Refer to it by path.)\n</file>`);
          continue;
        }
        budget -= buf.length;
        blocks.push(`<file path="${show(a.path)}">\n${buf.toString('utf8')}\n</file>`);
        readFiles.push({ path: path.resolve(a.path), mtimeMs: st.mtimeMs });
      } catch (e) {
        blocks.push(`<file path="${show(a.path)}">\n(Could not read: ${e.message})\n</file>`);
      }
    }
  }
  let body = text || '';
  if (blocks.length) body = `${body}${body ? '\n\n' : ''}Attached:\n\n${blocks.join('\n\n')}`;
  if (!images.length) return { content: body, readFiles };
  return { content: [{ type: 'text', text: body || 'See attached image(s).' }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))], readFiles };
}

module.exports = { resolve, expand };
