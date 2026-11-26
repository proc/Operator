#!/usr/bin/env node
'use strict';
// Builds the native Whisper engine (whisper.cpp's whisper-server) used for offline dictation.
// Downloads a pinned whisper.cpp release, verifies it, and builds a static binary with
// Metal on Apple Silicon. Output: vendor/whisper/<platform>-<arch>/whisper-server
//
//   npm run build:whisper            build if missing
//   npm run build:whisper -- --force rebuild
//   node scripts/build-whisper.js --optional   (used by postinstall: never fails the install)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const VERSION = 'v1.9.5';
const SHA256 = process.env.WHISPER_SRC_SHA256 || ''; // filled in below once pinned
const URL = `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${VERSION}.tar.gz`;

const root = path.join(__dirname, '..');
const buildDir = path.join(root, 'build', `whisper.cpp-${VERSION}`);
const outDir = path.join(root, 'vendor', 'whisper', `${process.platform}-${process.arch}`);
const exe = process.platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
const out = path.join(outDir, exe);
const args = process.argv.slice(2);
const optional = args.includes('--optional');

const log = (...a) => console.log('build-whisper:', ...a);
const run = (cmd, a, opts = {}) => execFileSync(cmd, a, { stdio: optional ? 'pipe' : 'inherit', ...opts });

async function main() {
  if (fs.existsSync(out) && !args.includes('--force')) { log('already built:', path.relative(root, out)); return; }
  for (const tool of ['cmake', 'tar']) {
    try { execFileSync(tool, ['--version'], { stdio: 'ignore' }); } catch { throw new Error(`${tool} is required to build the Whisper engine (macOS: brew install cmake and the Xcode command line tools; Windows: CMake and Visual Studio Build Tools with “Desktop development with C++”).`); }
  }
  fs.mkdirSync(path.dirname(buildDir), { recursive: true });
  const tarball = `${buildDir}.tar.gz`;
  if (!fs.existsSync(tarball)) {
    log('downloading', URL);
    const res = await fetch(URL);
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    fs.writeFileSync(tarball, Buffer.from(await res.arrayBuffer()));
  }
  const sum = crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
  const expected = SHA256 || PINNED[VERSION];
  if (expected && sum !== expected) { fs.rmSync(tarball); throw new Error(`checksum mismatch for ${VERSION} (got ${sum})`); }
  if (!expected) log(`sha256 ${sum} (not pinned yet)`);
  if (!fs.existsSync(path.join(buildDir, 'CMakeLists.txt'))) {
    fs.mkdirSync(buildDir, { recursive: true });
    run('tar', ['-xzf', tarball, '-C', buildDir, '--strip-components', '1']);
  }
  const cmakeBuild = path.join(buildDir, 'out');
  const flags = [
    '-DCMAKE_BUILD_TYPE=Release', '-DBUILD_SHARED_LIBS=OFF',
    '-DWHISPER_BUILD_EXAMPLES=ON', '-DWHISPER_BUILD_SERVER=ON', '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_SDL2=OFF', '-DWHISPER_CURL=OFF', '-DGGML_NATIVE=OFF',
    // Quiet the configure step: whisper.cpp still declares an old CMake minimum, ccache is optional,
    // and OpenMP isn't used (Accelerate/Metal on macOS, ggml's own threads elsewhere).
    '-DCMAKE_POLICY_VERSION_MINIMUM=3.10', '-DGGML_CCACHE=OFF', '-DGGML_OPENMP=OFF',
  ];
  if (process.platform === 'darwin') flags.push('-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON', '-DGGML_BLAS=ON');
  log('configuring');
  run('cmake', ['-S', buildDir, '-B', cmakeBuild, ...flags]);
  log('building whisper-server (takes a minute or two)');
  run('cmake', ['--build', cmakeBuild, '--config', 'Release', '--target', 'whisper-server', '-j', String(Math.max(2, require('os').cpus().length))]);
  const built = [path.join(cmakeBuild, 'bin', exe), path.join(cmakeBuild, 'bin', 'Release', exe)].find((p) => fs.existsSync(p));
  if (!built) throw new Error('whisper-server was not produced by the build');
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(built, out);
  fs.chmodSync(out, 0o755);
  fs.writeFileSync(path.join(outDir, 'VERSION'), `${VERSION}\n`);
  log('built', path.relative(root, out));
}

// Checksums of the release tarballs we've verified.
const PINNED = {
  'v1.9.5': 'ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720',
};

main().catch((e) => {
  console.error('build-whisper:', e.message);
  if (optional) { console.error('build-whisper: skipped (optional). Offline Whisper dictation needs it; run npm run build:whisper.'); process.exit(0); }
  process.exit(1);
});
