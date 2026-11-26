'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('../src/main/files.js');

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-files-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'const a = 1;\nconst b = 2;\n');
  fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([1, 2, 0, 3]));
  return dir;
}

test('paths resolve against the session folder, ~ and file://', () => {
  const dir = project();
  assert.strictEqual(files.resolvePath(dir, 'src/app.js'), path.join(dir, 'src', 'app.js'));
  assert.strictEqual(files.resolvePath(dir, '~/x.md'), path.join(os.homedir(), 'x.md'));
  assert.strictEqual(files.resolvePath(dir, `file://${path.join(dir, 'src', 'app.js')}`), path.join(dir, 'src', 'app.js'));
  const st = files.statPaths(dir, ['src/app.js', 'src', 'nope.js']);
  assert.deepStrictEqual(st.map((s) => [s.path, s.exists, s.dir]), [['src/app.js', true, false], ['src', true, true], ['nope.js', false, false]]);
});

test('the viewer reads text, images, binaries and folders', () => {
  const dir = project();
  const t = files.readForViewer(dir, 'src/app.js');
  assert.strictEqual(t.rel, 'src/app.js'); assert.strictEqual(t.text, 'const a = 1;\nconst b = 2;\n'); assert.strictEqual(t.truncated, false);
  assert.match(files.readForViewer(dir, 'logo.png').image, /^data:image\/png;base64,/);
  assert.strictEqual(files.readForViewer(dir, 'blob.bin').binary, true);
  assert.deepStrictEqual(files.readForViewer(dir, '.').entries.sort(), ['blob.bin', 'logo.png', 'src/']);
  assert.throws(() => files.readForViewer(dir, 'missing.txt'), /File not found: missing.txt/);
  assert.strictEqual(files.readForViewer(dir, path.join(os.tmpdir())).dir, true); // absolute paths outside the folder are fine
});

test('editor commands: arguments, quoting, custom command, falling back to the system app', async () => {
  assert.deepStrictEqual(files.editorArgs(['-g', '{file}:{line}'], '/a b/x.js', 12), ['-g', '/a b/x.js:12']);
  assert.deepStrictEqual(files.editorArgs(['{file}:{line}'], '/x.js', null), ['/x.js:1']);
  assert.deepStrictEqual(files.splitCommand(`"/Applications/My Editor/bin/ed" --line {line} '{file}'`), ['/Applications/My Editor/bin/ed', '--line', '{line}', '{file}']);
  if (process.platform === 'win32') return; // the fake editor below is a shell script
  const dir = project();
  const log = path.join(dir, 'called.txt');
  const fake = path.join(dir, 'fake-editor');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" > "${log}"\n`, { mode: 0o755 });
  const opened = [];
  const openPath = async (p) => { opened.push(p); return ''; };
  assert.strictEqual(await files.openInEditor({ cwd: dir, file: 'src/app.js', line: 2, editor: 'custom', command: `${fake} +{line} {file}`, openPath }), 'custom');
  for (let i = 0; i < 50 && !fs.existsSync(log); i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), `+2 ${path.join(dir, 'src', 'app.js')}`);
  // A custom command without {file} gets the file at the end.
  fs.rmSync(log);
  await files.openInEditor({ cwd: dir, file: 'src/app.js', editor: 'custom', command: fake, openPath });
  for (let i = 0; i < 50 && !fs.existsSync(log); i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), path.join(dir, 'src', 'app.js'));
  // System default, and a missing file.
  assert.strictEqual(await files.openInEditor({ cwd: dir, file: 'src/app.js', editor: 'system', openPath }), 'system');
  assert.deepStrictEqual(opened, [path.join(dir, 'src', 'app.js')]);
  await assert.rejects(files.openInEditor({ cwd: dir, file: 'nope.js', openPath }), /File not found/);
});
