// Shell (bash/zsh/sh) highlighting that knows where commands are. highlight.js's bash grammar
// only colours strings and a few built-ins, so `grep -n "x" | head` shows grep and head as plain
// text. This tokenizer tracks "command position" (start of a line, after | && || ; & ( { $( `,
// keywords like then/do, wrappers like sudo/env/xargs) and colours the program name there, plus
// strings, variables, flags, comments, operators, redirections and here-documents.
// Output uses hljs class names so every theme colours it. No DOM, so it can be tested on its own.

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const span = (cls, text) => (text ? `<span class="${cls}">${esc(text)}</span>` : '');

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function', 'in', 'time', '!', '[[', ']]', 'coproc']);
// After these, the next word is again a command.
const KW_THEN_CMD = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', 'time', '!', 'coproc']);
// Commands whose arguments start another command (after their own flags / assignments).
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'exec', 'nohup', 'command', 'builtin', 'nice', 'xargs', 'time', 'caffeinate', 'stdbuf', 'watch', 'npx', 'bunx', 'uvx']);
// Wrapper options that take a value (`sudo -u root cmd`, `nice -n 5 cmd`).
const WRAPPER_ARG_FLAGS = new Set(['-u', '-g', '-n', '-I', '-L', '-P', '-d', '-C', '-p', '-i', '-o', '-e']);

const META = /[\s|&;()<>'"`$#{}\\]/;

/** Highlight a shell command or script; returns HTML. */
export function highlightShell(src) {
  const s = String(src ?? '');
  let out = '';
  let i = 0;
  let cmdPos = true; // the next word is a command name
  let wrapper = null; // inside `sudo …` before its command
  let skipValue = false; // the wrapper flag just seen takes a value
  let lastKw = '';
  let currentCmd = ''; // the command whose arguments we're in
  const heredocs = []; // pending delimiters, read after the next newline
  const n = s.length;

  const startCommand = () => { cmdPos = true; wrapper = null; skipValue = false; };

  // `$var`, `${…}`, `$(…` (returns html and advances), or null when `$` is literal.
  const dollar = (inString) => {
    const rest = s.slice(i);
    let m;
    if ((m = rest.match(/^\$\{[^}\n]*\}/))) { i += m[0].length; return span('hljs-variable', m[0]); }
    if ((m = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*|[0-9#?@*!$-])/))) { i += m[0].length; return span('hljs-variable', m[0]); }
    if (!inString && rest.startsWith('$((')) { i += 3; return span('hljs-variable', '$(('); }
    if (!inString && rest.startsWith('$(')) { i += 2; startCommand(); return span('hljs-variable', '$('); }
    if (!inString && rest.startsWith("$'")) { // ANSI-C string
      let j = i + 2;
      while (j < n && s[j] !== "'") j += s[j] === '\\' ? 2 : 1;
      const t = s.slice(i, Math.min(j + 1, n)); i += t.length; return span('hljs-string', t);
    }
    return null;
  };

  const doubleQuoted = () => {
    let html = '';
    let buf = '"';
    i++;
    while (i < n && s[i] !== '"') {
      if (s[i] === '\\' && i + 1 < n) { buf += s.slice(i, i + 2); i += 2; continue; }
      if (s[i] === '$') {
        const at = i;
        const v = dollar(true);
        if (v != null) { html += span('hljs-string', buf) + v; buf = ''; continue; }
        i = at;
      }
      buf += s[i++];
    }
    if (i < n) { buf += '"'; i++; }
    return html + span('hljs-string', buf);
  };

  // A word: unquoted text plus any quoted or $ parts glued to it (`--name="x"`, `a$b`).
  // Returns { html, text, opened } where opened means it ended by opening `$(`.
  const word = () => {
    let html = '';
    let text = '';
    let plain = '';
    const flush = () => { html += esc(plain); plain = ''; };
    while (i < n) {
      const c = s[i];
      if (c === '\\' && i + 1 < n) { plain += s.slice(i, i + 2); text += s[i + 1]; i += 2; continue; }
      if (c === "'") {
        flush();
        let j = s.indexOf("'", i + 1); if (j < 0) j = n - 1;
        const t = s.slice(i, j + 1); html += span('hljs-string', t); text += t.slice(1, -1); i = j + 1; continue;
      }
      if (c === '"') { flush(); const at = i; html += doubleQuoted(); text += s.slice(at + 1, Math.max(at + 1, i - 1)); continue; }
      if (c === '$') {
        const at = i; const v = dollar(false);
        if (v != null) { flush(); html += v; text += s.slice(at, i); if (s.startsWith('$(', at) && !s.startsWith('$((', at)) return { html, text, opened: true }; continue; }
      }
      // Braces and # only count inside a word (brace expansion, a#b); at its start they're syntax.
      if ((c === '{' || c === '}' || c === '#') && (plain || text)) { plain += c; text += c; i++; continue; }
      if (c !== '$' && META.test(c)) break;
      plain += c; text += c; i++;
    }
    flush();
    return { html, text, opened: false };
  };

  while (i < n) {
    const c = s[i];
    const rest = s.slice(i);

    if (c === '\n') {
      out += '\n'; i++;
      // Here-document bodies follow the line that started them.
      while (heredocs.length && i < n) {
        const { delim, strip } = heredocs.shift();
        let body = '';
        let closed = false;
        while (i < n) {
          let e = s.indexOf('\n', i); if (e < 0) e = n;
          const line = s.slice(i, e);
          if ((strip ? line.replace(/^\t+/, '') : line) === delim) { out += span('hljs-string', body) + span('hljs-meta', line); i = e; closed = true; break; }
          body += line + (e < n ? '\n' : ''); i = e < n ? e + 1 : e;
        }
        if (!closed) out += span('hljs-string', body);
        else if (i < n && s[i] === '\n') { out += '\n'; i++; }
      }
      startCommand();
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { let j = i; while (j < n && /[ \t\r]/.test(s[j])) j++; out += s.slice(i, j); i = j; continue; }
    if (c === '\\' && s[i + 1] === '\n') { out += '\\\n'; i += 2; continue; } // line continuation keeps position
    if (c === '#') { let e = s.indexOf('\n', i); if (e < 0) e = n; out += span('hljs-comment', s.slice(i, e)); i = e; continue; }

    let m;
    // Here-document start: <<EOF, <<-'EOF', <<"EOF"
    if ((m = rest.match(/^<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/))) {
      heredocs.push({ delim: m[3], strip: !!m[1] });
      out += span('sh-op', '<<' + m[1]) + span('hljs-meta', rest.slice(2 + m[1].length, m[0].length));
      i += m[0].length; continue;
    }
    // Redirections: 2>&1, &>, >>, <<<, >|, <&-
    if ((m = rest.match(/^(\d*(?:>>|>&|<&|>\||<<<|<>|>|<)(?:\d+|-)?|&>>?)/))) { out += span('sh-op', m[0]); i += m[0].length; continue; }
    // Command separators
    if ((m = rest.match(/^(\|\||&&|\|&|;;&?|;&|\||;|&)/))) { out += span('sh-op', m[0]); i += m[0].length; startCommand(); continue; }
    if (c === '(' || c === ')') { out += span('sh-op', c); i++; if (c === '(') startCommand(); else cmdPos = false; continue; }
    if (c === '`') { out += span('sh-op', c); i++; startCommand(); continue; }
    if (cmdPos && (c === '{' || c === '}') && /^[{}](\s|;|$)/.test(rest)) { out += span('sh-op', c); i++; if (c === '{') startCommand(); else cmdPos = false; continue; }

    // NAME=value before a command (or as its own statement)
    if (cmdPos && (m = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)(\+?=)/))) {
      out += span('hljs-variable', m[1]) + esc(m[2]); i += m[0].length;
      const v = word(); out += v.html; // value; still in command position
      continue;
    }

    const at = i;
    const w = word();
    if (w.opened) { out += w.html; continue; }
    if (i === at) { out += esc(c); i++; continue; } // stray character
    const { text, html } = w;
    const bare = !/<span/.test(html); // no quoted/variable parts

    if (cmdPos) {
      if (wrapper && text.startsWith('-')) {
        out += html; // a flag of sudo/env/xargs…
        skipValue = wrapper === 'xargs' ? /^-[IdLPn]$/.test(text) : WRAPPER_ARG_FLAGS.has(text);
        continue;
      }
      if (wrapper && skipValue) { out += html; skipValue = false; continue; }
      if (bare && KEYWORDS.has(text) && text !== 'in') {
        out += span('hljs-keyword', text); lastKw = text;
        if (!KW_THEN_CMD.has(text)) { cmdPos = false; wrapper = null; }
        continue;
      }
      out += `<span class="hljs-title function_">${html}</span>`;
      currentCmd = text.split('/').pop();
      if (WRAPPERS.has(text)) { wrapper = text; cmdPos = true; skipValue = false; } else { cmdPos = false; wrapper = null; }
      lastKw = '';
      continue;
    }
    if (currentCmd === 'find' && /^-(exec|execdir|ok|okdir)$/.test(text)) { out += html; cmdPos = true; continue; } // find … -exec cmd {} \;
    if (bare && text === 'in' && ['for', 'case', 'select'].includes(lastKw)) { out += span('hljs-keyword', 'in'); lastKw = ''; continue; }
    out += html;
  }
  return out;
}
