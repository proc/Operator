import { Marked } from '../../node_modules/marked/lib/marked.esm.js';
import { escapeHtml } from './util.js';
import { highlightCode, highlight, langForPath, languageTitle, onLanguageLoaded } from './highlight.js';

export { highlight, langForPath };

const marked = new Marked({ gfm: true, breaks: false });

marked.use({
  renderer: {
    // Never render raw HTML from model output.
    html({ text }) { return escapeHtml(text); },
    code({ text, lang }) {
      // Info strings can be "ts", "python title=x.py", "{.rust}", or a file name like "src/app.tsx".
      let info = (lang || '').trim().split(/\s+/)[0].replace(/^\{?\.?|\}$/g, '').toLowerCase();
      if (info.includes('/') || /\.[a-z0-9]+$/.test(info)) info = langForPath(info) || info;
      const r = highlightCode(text, info, { auto: !info });
      const label = info ? languageTitle(info) : r.language ? languageTitle(r.language) : 'text';
      const pending = r.pending ? ` data-pending-lang="${r.language}"` : '';
      return `<div class="codeblock"><div class="codeblock-head"><span>${escapeHtml(label)}</span><button class="copy-btn" data-copy>Copy</button></div><pre><code class="hljs"${pending}>${r.html}</code></pre></div>`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      // [app.js:42](src/app.js:42): a file in the project, opened in Operator's file viewer.
      const f = parseFileHref(href);
      if (f) return fileLinkHtml(f, text);
      const safe = /^(https?:|mailto:)/i.test(href || '') ? href : '#';
      return `<a href="${escapeHtml(safe)}" target="_blank" rel="noreferrer"${title ? ` title="${escapeHtml(title)}"` : ''}>${text}</a>`;
    },
    image({ href, text }) {
      if (/^(https?:|data:image\/)/i.test(href || '')) return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}" loading="lazy">`;
      return escapeHtml(`![${text}](${href})`);
    },
    codespan({ text }) {
      return `<code class="inline">${text}</code>`;
    },
  },
});

/**
 * A link target that is a file: a relative or absolute path, ~/…, or file://…, optionally with a
 * line (":42", ":42-50", "#L42", "#L42-L50"). Returns { path, line, end } or null (web links, anchors).
 */
export function parseFileHref(href) {
  let s = String(href || '').trim();
  if (!s || s.startsWith('#') || /^(?!file:)[a-z][a-z0-9+.-]*:/i.test(s) && !/^[A-Za-z]:[\\/]/.test(s)) return null;
  try { s = decodeURI(s); } catch {}
  let line = null, end = null, m;
  if ((m = s.match(/#L(\d+)(?:-L?(\d+))?$/))) { line = +m[1]; end = m[2] ? +m[2] : null; s = s.slice(0, m.index); }
  else if ((m = s.match(/:(\d+)(?:[-:](\d+))?$/)) && !/^[A-Za-z]$/.test(s.slice(0, m.index))) { line = +m[1]; end = m[2] && +m[2] > +m[1] ? +m[2] : null; s = s.slice(0, m.index); }
  if (!s || /[<>"|?*\u0000]/.test(s.replace(/^[A-Za-z]:/, ''))) return null;
  return { path: s, line, end };
}

export function fileLinkHtml({ path, line, end }, inner) {
  const loc = line ? `:${line}${end ? `-${end}` : ''}` : '';
  return `<a class="file-link" href="#" data-file="${escapeHtml(path)}"${line ? ` data-line="${line}"` : ''}${end ? ` data-end="${end}"` : ''} title="${escapeHtml(path + loc)} — click to view, ⌘-click to open in your editor">${inner}</a>`;
}

const cache = new Map();

export function renderMarkdown(src) {
  if (!src) return '';
  const hit = cache.get(src);
  if (hit) return hit;
  let html;
  try { html = marked.parse(src); } catch { html = `<pre>${escapeHtml(src)}</pre>`; }
  if (src.length > 200 && !html.includes('data-pending-lang')) {
    cache.set(src, html);
    if (cache.size > 300) cache.delete(cache.keys().next().value);
  }
  return html;
}

/** Streaming render: closes an unterminated code fence so partial output highlights correctly. */
export function renderStreaming(src) {
  const fences = (src.match(/^\s*```/gm) || []).length;
  const s = fences % 2 ? src + '\n```' : src;
  try { return marked.parse(s); } catch { return `<pre>${escapeHtml(src)}</pre>`; }
}

/**
 * A streaming reply split into its top-level blocks (paragraph, list, table, code block, …), each
 * with its source and a function for its HTML, so a renderer can keep finished blocks and rebuild only the last one.
 * Only the last block can still change as more text arrives. `live` closes an unterminated code
 * fence. Returns null if the source can't be parsed (render it whole instead).
 */
export function streamBlocks(src, { live = true } = {}) {
  const fences = (src.match(/^\s*```/gm) || []).length;
  // Close an open code block. A closing fence that's only half typed ("`" or "``") is left out, or it
  // would show as an extra line of code that disappears a moment later.
  // Likewise a heading still being typed ("#" before "##") isn't shown as the wrong size.
  let s = src;
  if (live && fences % 2) { s = s.replace(/\n[ \t]*`{1,2}$/, ''); s += s.endsWith('\n') ? '```' : '\n```'; } // no blank line before the fence
  if (live && !(fences % 2)) s = s.replace(/(^|\n)#{1,6}$/, '$1');
  let tokens;
  try { tokens = marked.lexer(s); } catch { return null; }
  const groups = [];
  for (const t of tokens) {
    // Blank lines belong to the block before them, so a block's source only changes while it's last.
    if (t.type === 'space' && groups.length) { groups.at(-1).raw += t.raw; groups.at(-1).tokens.push(t); continue; }
    groups.push({ raw: t.raw, tokens: [t] });
  }
  // HTML is made on demand: blocks the renderer keeps never need it.
  return groups.map((g) => ({
    raw: g.raw,
    html() {
      try { return marked.parser(Object.assign(g.tokens, { links: tokens.links })); } catch { return `<pre>${escapeHtml(g.raw)}</pre>`; }
    },
  }));
}

// Cached HTML may contain code rendered before its grammar loaded.
onLanguageLoaded(() => cache.clear());
