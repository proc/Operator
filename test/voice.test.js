'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { VoiceModels, readZip, toTarGz, looksLikeModel } = require('../src/main/voice');

/** Minimal zip writer (deflate) for tests. */
function makeZip(files) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const comp = name.endsWith('/') ? Buffer.alloc(0) : zlib.deflateRawSync(data);
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(name.endsWith('/') ? 0 : 8, 8);
    lh.writeUInt32LE(zlib.crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(name.endsWith('/') ? 0 : 8, 10);
    ch.writeUInt32LE(zlib.crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, comp); central.push(ch, n);
    offset += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const MODEL = {
  'vosk-model-small-xx/': '',
  'vosk-model-small-xx/am/final.mdl': 'acoustic model bytes',
  'vosk-model-small-xx/conf/mfcc.conf': '--use-energy=false\n',
  'vosk-model-small-xx/graph/phones/word_boundary.int': '1 nonword\n',
  [`vosk-model-small-xx/graph/${'deep/'.repeat(22)}long-name.txt`]: 'path longer than 100 chars',
};

test('zip models convert to a .tar.gz with one top-level folder that tar can read', () => {
  const entries = readZip(makeZip(MODEL));
  assert.ok(looksLikeModel(entries));
  const gz = toTarGz(entries, 'vosk-model-small-xx');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-vosk-'));
  fs.writeFileSync(path.join(dir, 'm.tar.gz'), gz);
  const list = execFileSync('tar', ['-tzf', path.join(dir, 'm.tar.gz')], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.ok(list.every((n) => n.startsWith('vosk-model-small-xx/')), list.join(','));
  execFileSync('tar', ['-xzf', path.join(dir, 'm.tar.gz'), '-C', dir]);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'vosk-model-small-xx/am/final.mdl'), 'utf8'), 'acoustic model bytes');
  assert.strictEqual(fs.readFileSync(path.join(dir, `vosk-model-small-xx/graph/${'deep/'.repeat(22)}long-name.txt`), 'utf8'), 'path longer than 100 chars');
});

test('model store: import from folder and zip, serve over the private scheme, remove', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'op-vosk-'));
  const store = new VoiceModels(root);
  // A folder without its own top-level dir inside: files at the root of the chosen folder.
  const folder = path.join(root, 'my-model');
  for (const [n, c] of Object.entries(MODEL)) {
    const rel = n.replace(/^vosk-model-small-xx\/?/, '');
    if (!rel) continue;
    const p = path.join(folder, rel);
    if (n.endsWith('/')) fs.mkdirSync(p, { recursive: true }); else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); }
  }
  const a = await store.import(folder);
  assert.strictEqual(a.id, 'custom-my-model');
  const zipPath = path.join(root, 'other-model.zip');
  fs.writeFileSync(zipPath, makeZip(MODEL));
  await store.import(zipPath);
  const ids = store.list().filter((m) => m.installed).map((m) => m.id);
  assert.deepStrictEqual(ids.sort(), ['custom-my-model', 'custom-other-model']);

  const url = store.urlFor('custom-my-model');
  assert.match(url, /^voskmodel:\/\/model\/custom-my-model-[0-9a-f]{8}\.tar\.gz$/);
  const res = await store.serve({ url });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
  const out = path.join(root, 'served.tar.gz');
  fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
  const list = execFileSync('tar', ['-tzf', out], { encoding: 'utf8' });
  assert.match(list, /^my-model\/am\/final\.mdl$/m, 'folder contents were wrapped in one top-level folder');
  assert.strictEqual((await store.serve({ url: 'voskmodel://model/nope-00000000.tar.gz' })).status, 404);

  await assert.rejects(store.import(path.join(root, 'served.tar.gz').replace('served', 'missing')), /ENOENT/);
  const notModel = path.join(root, 'junk'); fs.mkdirSync(notModel); fs.writeFileSync(path.join(notModel, 'a.txt'), 'x');
  await assert.rejects(store.import(notModel), /doesn't look like a Vosk model/);

  await store.remove('custom-my-model');
  assert.strictEqual(store.urlFor('custom-my-model'), null);
});
