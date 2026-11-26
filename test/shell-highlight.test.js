// The shell highlighter colours command names wherever a command can start.
const test = require('node:test');
const assert = require('node:assert');

let highlightShell;
test.before(async () => { ({ highlightShell } = await import('../src/renderer/shell-highlight.js')); });

// Compact view: [CMD:x] [STR:x] [VAR:x] [KW:x] [OP:x] [COM:x] [META:x]
const NAMES = { 'hljs-title function_': 'CMD', 'hljs-string': 'STR', 'hljs-variable': 'VAR', 'hljs-keyword': 'KW', 'hljs-comment': 'COM', 'sh-op': 'OP', 'hljs-meta': 'META' };
const view = (src) => highlightShell(src)
  .replace(/<span class="([^"]+)">/g, (_, c) => `[${NAMES[c] || c}:`).replace(/<\/span>/g, ']')
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('commands after pipes and && are highlighted; strings too', () => {
  assert.strictEqual(view('grep -n -i "a\\|b" README.md | head'), '[CMD:grep] -n -i [STR:"a\\|b"] README.md [OP:|] [CMD:head]');
  assert.strictEqual(view('cd /x && FOO=1 npm test 2>&1 | tail -5'), '[CMD:cd] /x [OP:&&] [VAR:FOO]=1 [CMD:npm] test [OP:2>&1] [OP:|] [CMD:tail] -5');
});

test('wrappers, substitutions and variables', () => {
  assert.strictEqual(view('sudo -u root rm -rf "$HOME/t"'), '[CMD:sudo] -u root [CMD:rm] -rf [STR:"][VAR:$HOME][STR:/t"]');
  assert.strictEqual(view('echo $(date) `whoami`'), '[CMD:echo] [VAR:$(][CMD:date][OP:)] [OP:`][CMD:whoami][OP:`]');
  assert.strictEqual(view('find . -name "*.js" -exec wc -l {} \\;'), '[CMD:find] . -name [STR:"*.js"] -exec [CMD:wc] -l {} \\;');
});

test('keywords, comments and here-documents', () => {
  assert.strictEqual(view('for f in *.js; do echo $f; done # c'), '[KW:for] f [KW:in] *.js[OP:;] [KW:do] [CMD:echo] [VAR:$f][OP:;] [KW:done] [COM:# c]');
  assert.strictEqual(view("cat > a <<'EOF'\nhi $x\nEOF\nls"), "[CMD:cat] [OP:>] a [OP:<<][META:'EOF']\n[STR:hi $x\n][META:EOF]\n[CMD:ls]");
});

test('escapes HTML and never loses text', () => {
  const src = 'echo "<b>" && x=$((1+2)) ; cat <<<"$y" > /dev/null # <i>\nawk \'{print $1}\' f | sort -u';
  const html = highlightShell(src);
  assert.ok(!/<b>|<i>/.test(html));
  const text = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  assert.strictEqual(text, src);
});
