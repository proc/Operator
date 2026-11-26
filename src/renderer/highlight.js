// Syntax highlighting for every place the app shows code.
// The common highlight.js bundle (~37 languages) is loaded up front; the other ~150 grammars are
// imported the first time they're needed, and anything shown before then is re-highlighted in place.
import hljs from '../../node_modules/@highlightjs/cdn-assets/es/highlight.min.js';
import { LANGUAGES } from './vendor/hljs-index.js';
import { escapeHtml } from './util.js';
import { highlightShell } from './shell-highlight.js';

const GRAMMARS = '../../node_modules/@highlightjs/cdn-assets/es/languages/';

// name/alias -> grammar name
const ALIAS = new Map();
for (const [name, l] of Object.entries(LANGUAGES)) {
  ALIAS.set(name, name);
  for (const a of l.aliases) if (!ALIAS.has(a)) ALIAS.set(a, name);
}
// Names people (and models) use that highlight.js spells differently, plus file extensions.
const EXTRA = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', node: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  py: 'python', pyw: 'python', pyi: 'python', ipython: 'python',
  sh: 'bash', zsh: 'bash', ksh: 'bash', shell: 'bash', shellscript: 'bash', bashrc: 'bash', zshrc: 'bash', fish: 'bash',
  console: 'shell', terminal: 'shell', shellsession: 'shell',
  yml: 'yaml', md: 'markdown', mdx: 'markdown', markdown: 'markdown', rst: 'plaintext',
  html: 'xml', htm: 'xml', xhtml: 'xml', svg: 'xml', vue: 'xml', svelte: 'xml', astro: 'xml', plist: 'xml', xaml: 'xml', csproj: 'xml',
  json: 'json', jsonc: 'json', json5: 'json', jsonl: 'json', ndjson: 'json', geojson: 'json', webmanifest: 'json',
  toml: 'ini', cfg: 'ini', conf: 'ini', properties: 'properties', env: 'bash', editorconfig: 'ini',
  dockerfile: 'dockerfile', docker: 'dockerfile', containerfile: 'dockerfile',
  makefile: 'makefile', make: 'makefile', mk: 'makefile', mak: 'makefile',
  proto: 'protobuf', gql: 'graphql', graphqls: 'graphql',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', pwsh: 'powershell',
  bat: 'dos', cmd: 'dos',
  h: 'c', 'c++': 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', ino: 'arduino',
  cs: 'csharp', 'c#': 'csharp', fs: 'fsharp', 'f#': 'fsharp', vb: 'vbnet',
  kt: 'kotlin', kts: 'kotlin', rs: 'rust', rb: 'ruby', gemspec: 'ruby', podspec: 'ruby', ex: 'elixir', exs: 'elixir', eex: 'elixir', heex: 'elixir',
  erl: 'erlang', hrl: 'erlang', hs: 'haskell', lhs: 'haskell', ml: 'ocaml', mli: 'ocaml', clj: 'clojure', cljs: 'clojure', cljc: 'clojure', edn: 'clojure',
  scala: 'scala', sc: 'scala', sbt: 'scala', groovy: 'groovy', gradle: 'gradle', dart: 'dart', jl: 'julia', r: 'r', m: 'objectivec', mm: 'objectivec', objc: 'objectivec',
  pl: 'perl', pm: 'perl', lua: 'lua', nim: 'nim', cr: 'crystal', v: 'verilog', sv: 'verilog', vhd: 'vhdl', zig: 'plaintext',
  tf: 'ini', tfvars: 'ini', hcl: 'ini', nix: 'nix', sol: 'javascript', wgsl: 'plaintext', glsl: 'glsl', frag: 'glsl', vert: 'glsl', hlsl: 'cpp',
  sql: 'sql', psql: 'pgsql', mysql: 'sql', sqlite: 'sql', prisma: 'typescript',
  css: 'css', scss: 'scss', sass: 'scss', less: 'less', styl: 'stylus',
  diff: 'diff', patch: 'diff', log: 'accesslog', csv: 'plaintext', tsv: 'plaintext', txt: 'plaintext', text: 'plaintext', plain: 'plaintext', output: 'plaintext',
  asm: 'x86asm', s: 'armasm', nasm: 'x86asm', wasm: 'wasm', wat: 'wasm',
  tex: 'latex', bib: 'latex', applescript: 'applescript', scpt: 'applescript', vim: 'vim', vimrc: 'vim',
  cmake: 'cmake', nginx: 'nginx', apache: 'apache', htaccess: 'apache', http: 'http', rest: 'http',
  swift: 'swift', go: 'go', java: 'java', php: 'php', twig: 'twig', erb: 'erb', haml: 'haml', pug: 'plaintext', jinja: 'django', j2: 'django', hbs: 'handlebars', handlebars: 'handlebars', mustache: 'handlebars',
};
const FILENAMES = {
  dockerfile: 'dockerfile', containerfile: 'dockerfile', makefile: 'makefile', gnumakefile: 'makefile', 'cmakelists.txt': 'cmake',
  gemfile: 'ruby', rakefile: 'ruby', podfile: 'ruby', vagrantfile: 'ruby', brewfile: 'ruby', 'build.gradle': 'gradle',
  '.bashrc': 'bash', '.zshrc': 'bash', '.profile': 'bash', '.bash_profile': 'bash', '.env': 'bash', '.gitconfig': 'ini', '.npmrc': 'ini',
  'nginx.conf': 'nginx', '.htaccess': 'apache', 'go.mod': 'go', 'cargo.lock': 'ini', 'package-lock.json': 'json', 'tsconfig.json': 'json', justfile: 'makefile',
};

/** Canonical highlight.js language for a name, alias or extension; null if unknown. */
export function resolveLanguage(name) {
  const n = String(name || '').trim().toLowerCase().replace(/^\./, '');
  if (!n) return null;
  if (EXTRA[n]) return EXTRA[n];
  return ALIAS.get(n) || null;
}

/** Language for a file path, from its name or extension. */
export function langForPath(p) {
  const base = String(p || '').split(/[\\/]/).pop().toLowerCase();
  if (FILENAMES[base]) return FILENAMES[base];
  if (/^dockerfile[.-]/.test(base) || base.endsWith('.dockerfile')) return 'dockerfile';
  if (!base.includes('.')) return '';
  return resolveLanguage(base.split('.').pop()) || '';
}

// ---------------------------------------------------------------- loading
const loading = new Map();
const waiters = new Map(); // language -> Set<callback>

/** Loads a grammar if needed. Resolves to the language name (or null if it can't be loaded). */
export function ensureLanguage(name) {
  const lang = resolveLanguage(name);
  if (!lang) return Promise.resolve(null);
  if (hljs.getLanguage(lang)) return Promise.resolve(lang);
  if (!LANGUAGES[lang]) return Promise.resolve(null);
  if (!loading.has(lang)) {
    loading.set(lang, import(`${GRAMMARS}${lang}.min.js`).then((m) => {
      hljs.registerLanguage(lang, m.default);
      onLoaded(lang);
      return lang;
    }).catch(() => null));
  }
  return loading.get(lang);
}

function onLoaded(lang) {
  // Markdown code blocks rendered before the grammar arrived.
  for (const el of document.querySelectorAll(`code[data-pending-lang="${lang}"]`)) {
    try { el.innerHTML = hljs.highlight(el.textContent, { language: lang, ignoreIllegals: true }).value; } catch {}
    el.removeAttribute('data-pending-lang');
  }
  for (const fn of waiters.get(lang) || []) { try { fn(); } catch {} }
  waiters.delete(lang);
  for (const fn of loadedListeners) fn(lang);
}
const loadedListeners = new Set();
/** Called whenever a grammar finishes loading (e.g. to drop cached HTML). */
export function onLanguageLoaded(fn) { loadedListeners.add(fn); }

/** Run `fn` once `lang` is available (now, if it already is). */
export function whenLanguage(lang, fn) {
  const l = resolveLanguage(lang);
  if (!l || hljs.getLanguage(l)) return false;
  if (!waiters.has(l)) waiters.set(l, new Set());
  waiters.get(l).add(fn);
  ensureLanguage(l);
  return true;
}

// ---------------------------------------------------------------- highlighting
const AUTO_LIMIT = 20000;
// Candidates for unlabelled code, most common first (ties go to the earlier one).
const AUTO_CANDIDATES = ['python', 'javascript', 'typescript', 'bash', 'json', 'go', 'rust', 'java', 'c', 'cpp', 'csharp', 'ruby', 'php', 'sql', 'yaml', 'xml', 'kotlin', 'swift', 'shell', 'diff', 'markdown', 'ini', 'makefile', 'css', 'scss', 'lua', 'perl', 'r'];
const SHEBANG = [[/python/, 'python'], [/node|deno|bun/, 'javascript'], [/ruby/, 'ruby'], [/perl/, 'perl'], [/php/, 'php'], [/(ba|z|k)?sh\b/, 'bash']];

/** Best guess for unlabelled code, or null. */
export function guessLanguage(text) {
  const t = String(text);
  const first = t.trimStart().split('\n', 1)[0];
  if (first.startsWith('#!')) for (const [re, l] of SHEBANG) if (re.test(first)) return l;
  const looksCss = /[#.\w-][^{\n]*\{[^}]*\b[\w-]+\s*:\s*[^;{}]+;/.test(t) && !/\b(def|function|class|import|return|const|let|var|fn)\b/.test(t);
  let best = null, bestRel = 0;
  for (const l of AUTO_CANDIDATES) {
    if ((l === 'css' || l === 'scss') && !looksCss) continue;
    if (!hljs.getLanguage(l)) continue;
    let rel = 0;
    try { rel = hljs.highlight(t, { language: l, ignoreIllegals: false }).relevance; } catch { continue; } // illegal syntax for this language
    if (rel > bestRel) { best = l; bestRel = rel; }
  }
  return bestRel >= 3 ? best : null;
}

/**
 * Highlights `code`. Returns { html, language, pending }.
 * pending: the grammar is loading; the caller can re-render via whenLanguage().
 * auto: guess the language when none is given.
 */
export function highlightCode(code, lang, { auto = false } = {}) {
  const text = String(code ?? '');
  const l = resolveLanguage(lang);
  if (l === 'plaintext') return { html: escapeHtml(text), language: 'plaintext', pending: false };
  // Our own shell highlighter: it colours command names, which highlight.js's grammar doesn't.
  if (l === 'bash') return { html: highlightShell(text), language: 'bash', pending: false };
  if (l && hljs.getLanguage(l)) {
    try { return { html: hljs.highlight(text, { language: l, ignoreIllegals: true }).value, language: l, pending: false }; } catch {}
  }
  if (l && LANGUAGES[l]) { ensureLanguage(l); return { html: escapeHtml(text), language: l, pending: true }; }
  if ((auto || lang) && text.length < AUTO_LIMIT && text.trim()) {
    const g = guessLanguage(text);
    if (g) { try { return { html: hljs.highlight(text, { language: g, ignoreIllegals: true }).value, language: g, pending: false }; } catch {} }
  }
  return { html: escapeHtml(text), language: l || '', pending: false };
}

/** Back-compat helper: highlighted HTML only. */
export function highlight(code, lang) { return highlightCode(code, lang).html; }

/** Splits highlighted HTML into lines, closing and reopening spans so multi-line tokens stay coloured. */
export function splitHtmlLines(html) {
  const lines = [];
  const stack = [];
  let cur = '';
  const re = /<span class="([^"]*)">|<\/span>|\n|[^<\n]+|</g;
  let m;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (m[1] !== undefined) { stack.push(m[1]); cur += tok; }
    else if (tok === '</span>') { stack.pop(); cur += tok; }
    else if (tok === '\n') {
      lines.push(cur + '</span>'.repeat(stack.length));
      cur = stack.map((c) => `<span class="${c}">`).join('');
    } else cur += tok;
  }
  lines.push(cur);
  return lines;
}

/** Display name for a language (for code block headers). */
export function languageTitle(lang) {
  const l = resolveLanguage(lang);
  return (l && LANGUAGES[l]?.title) || lang || 'text';
}

export { hljs };
