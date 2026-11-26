'use strict';
// Windows behaviour that can be checked from any OS: which shell runs commands, and the build config.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { shellBin } = require('../src/main/tools/shell.js');

function fakeWindows() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'op-win-'));
  const env = { ProgramFiles: path.join(root, 'Program Files'), LOCALAPPDATA: path.join(root, 'AppData', 'Local'), SystemRoot: path.join(root, 'Windows'), PATH: '', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const put = (...p) => { fs.mkdirSync(path.join(...p.slice(0, -1)), { recursive: true }); fs.writeFileSync(path.join(...p), ''); };
  return { env, put };
}

test('Windows: cmd, then Windows PowerShell, then Git Bash (preferred), never WSL', () => {
  const { env, put } = fakeWindows();
  let sh = shellBin({ platform: 'win32', env });
  assert.deepStrictEqual([sh.kind, sh.bin, sh.args('dir')], ['cmd', env.ComSpec, ['/d', '/s', '/c', 'dir']]);
  put(env.SystemRoot, 'System32', 'bash.exe'); // WSL's bash: ignored
  put(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  sh = shellBin({ platform: 'win32', env });
  assert.strictEqual(sh.kind, 'powershell');
  assert.deepStrictEqual(sh.args('Get-ChildItem'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'Get-ChildItem']);
  put(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'); // per-user Git for Windows
  sh = shellBin({ platform: 'win32', env });
  assert.deepStrictEqual([sh.kind, sh.label, sh.args('ls -la')], ['bash', 'Git Bash', ['-c', 'ls -la']]);
  assert.ok(sh.bin.endsWith(path.join('Git', 'bin', 'bash.exe')));
  assert.strictEqual(shellBin({ platform: 'win32', env: { ...env, OPERATOR_SHELL: 'C:\\tools\\pwsh.exe' } }).kind, 'powershell');
});

test('build: Windows targets, scripts, and the optional Whisper folder', () => {
  const pkg = require('../package.json');
  assert.match(pkg.scripts['dist:win'], /electron-builder --win --x64$/);
  assert.match(pkg.scripts['dist:win'], /build-whisper\.js --optional/); // Whisper never blocks a Windows build
  assert.deepStrictEqual(pkg.build.win.target, ['nsis', 'zip']);
  assert.ok(fs.existsSync(path.join(__dirname, '..', pkg.build.win.icon)));
  assert.strictEqual(pkg.build.win.extraResources[0].from, 'vendor/whisper/win32-${arch}');
  assert.strictEqual(pkg.build.nsis.oneClick, false);
  // Scripts in the Windows path must not need a Unix shell.
  for (const step of pkg.scripts['dist:win'].split('&&').map((x) => x.trim())) assert.match(step, /^(node|electron-builder) /, step);
});
