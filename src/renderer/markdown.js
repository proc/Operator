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
