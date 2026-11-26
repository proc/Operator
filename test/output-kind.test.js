// Which command output gets highlighted, and how.
const test = require('node:test');
const assert = require('node:assert');

let m;
test.before(async () => { m = await import('../src/renderer/output-kind.js'); });

test('the status line Operator adds is split off', () => {
  assert.deepStrictEqual(m.splitTrailer('a\nb\n\nExit code: 0'), { body: 'a\nb', trailer: 'Exit code: 0', exit: 0 });
  assert.deepStrictEqual(m.splitTrailer('x\n\nExit code: 2'), { body: 'x', trailer: 'Exit code: 2', exit: 2 });
  assert.strictEqual(m.splitTrailer('x\n\nCommand timed out after 120s and was killed.').trailer, 'Command timed out after 120s and was killed.');
  assert.deepStrictEqual(m.splitTrailer('no trailer here'), { body: 'no trailer here', trailer: '', exit: null });
});

test('files printed by cat, head, tail, sed -n and bat', () => {
  const f = m.printedFile;
  assert.strictEqual(f('cat src/app.js'), 'src/app.js');
  assert.strictEqual(f('head -n 40 "src/my file.py"'), 'src/my file.py');
  assert.strictEqual(f('tail -20 server.go'), 'server.go');
  assert.strictEqual(f("sed -n '10,40p' lib/x.rs"), 'lib/x.rs');
  assert.strictEqual(f('cd web && cat package.json'), 'package.json');
  assert.strictEqual(f('cat src/app.ts | head -50'), 'src/app.ts');
  assert.strictEqual(f('cat Dockerfile'), 'Dockerfile');
  for (const no of ['cat a.js b.js', 'cat -n a.js', 'cat a.js | grep x', 'cat a.js > b.js', 'cat $(ls)', 'cat notes', 'grep x a.js', "sed 's/a/b/' a.js", 'ls -la']) assert.strictEqual(f(no), null, no);
});

test('kinds: diff, JSON, code, grep, otherwise plain', () => {
  const diff = 'diff --git a/x.js b/x.js\nindex 1..2 100644\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n-old\n+new\n same';
  assert.deepStrictEqual(m.outputKind('git diff', diff), { kind: 'diff' });
  assert.deepStrictEqual(m.outputKind('git --no-pager show HEAD', diff), { kind: 'diff' });
  assert.deepStrictEqual(m.outputKind('some-tool', diff), { kind: 'diff' }); // recognized by shape too
  assert.strictEqual(m.outputKind('git diff --stat', ' x.js | 2 +-\n 1 file changed'), null);
  assert.deepStrictEqual(m.outputKind('curl -s api/x', '{"a": [1, 2], "b": null}'), { kind: 'json' });
  assert.strictEqual(m.outputKind('echo', '{not json}'), null);
  assert.deepStrictEqual(m.outputKind('cat src/app.js', 'const a = 1;'), { kind: 'code', path: 'src/app.js' });
  assert.deepStrictEqual(m.outputKind('rg -n TODO src', 'src/a.js:12:// TODO x\nsrc/b.js:3:// TODO y'), { kind: 'grep' });
  assert.strictEqual(m.outputKind('grep -c x a.js', '3'), null);
  assert.strictEqual(m.outputKind('npm test', 'ok 1 - passes\n# pass 1'), null);
  assert.strictEqual(m.outputKind('cat a.js', '(no output)'), null);
});

test('diff lines get classes; "---" inside a hunk is a removed line', () => {
  const html = m.diffHtml('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n--- removed dashes\n+<added>\n ctx');
  assert.match(html, /<span class="dmeta">diff --git a\/x b\/x<\/span>/);
  assert.match(html, /<span class="dfile">--- a\/x<\/span>/);
  assert.match(html, /<span class="dhunk">@@ -1 \+1 @@<\/span>/);
  assert.match(html, /<span class="ddel">--- removed dashes<\/span>/);
  assert.match(html, /<span class="dadd">\+&lt;added&gt;<\/span>/); // escaped
  assert.match(html, /\n ctx$/);
});
