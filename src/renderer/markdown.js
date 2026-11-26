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

// Cached HTML may contain code rendered before its grammar loaded.
onLanguageLoaded(() => cache.clear());
