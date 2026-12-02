'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../src/main/store');
const { Storage, clearPendingGpuCache } = require('../src/main/storage');

test('storage info and clearing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ud-'));
  fs.mkdirSync(path.join(dir, 'Cache'));
  fs.writeFileSync(path.join(dir, 'Cache', 'blob'), Buffer.alloc(5000));
  const put = (rel, n) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), Buffer.alloc(n)); };
  put('Partitions/operator-browser/Cache/x', 7000);
  put('Partitions/operator-browser/Service Worker/sw', 1000);
  put('Partitions/operator-browser/Cookies', 400);
  put('IndexedDB/vosk.blob/1', 2000);
  put('whisper-models/small.bin', 9000);
  put('voice-models/en.tar.gz', 6000);
  put('config.json', 100);
  const store = (sub, id) => ({ list: () => [{ id, installed: fs.existsSync(path.join(dir, sub)) }, { id: 'absent', installed: false }], remove: async (x) => { assert.strictEqual(x, id); fs.rmSync(path.join(dir, sub)); } });
  const calls = [];
  const fakeSes = (name) => ({ clearCache: async () => calls.push(`${name}:cache`), clearCodeCaches: async () => {}, clearStorageData: async (o) => calls.push(`${name}:${o.storages.join(',')}`) });
  const sessions = new SessionStore(dir);
  const mk = (age, extra = {}) => { const s = sessions.create({ cwd: dir }); Object.assign(s, { messages: [{ role: 'user', content: 'x' }], updatedAt: Date.now() - age * 864e5 }, extra); sessions.save(s, true); return s; };
  const recent = mk(1, { checkpoints: { m1: { '/a': { c: 'x'.repeat(3000) } } }, archived: [{ role: 'user', content: 'y'.repeat(2000) }] });
  const old = mk(60);
  const oldPinned = mk(60, { pinned: true });
  const running = mk(90);
  const st = new Storage({ userData: dir, sessions, electronSession: fakeSes('app'), isRunning: (id) => id === running.id, browserSession: () => fakeSes('browser'), whisper: store('whisper-models/small.bin', 'small'), voice: store('voice-models/en.tar.gz', 'en') });

  let info = await st.info();
  assert.strictEqual(info.sessions.count, 4);
  assert.strictEqual(info.cache, 5000 + 7000 + 1000 + 2000, 'browser caches and the recognizer copy count as cache');
  assert.strictEqual(info.models, 15000);
  assert.strictEqual(info.browser, 400);
  assert.strictEqual(info.other, 100, 'only settings are left as Other');
  assert.strictEqual(info.total, info.cache + info.sessions.bytes + info.models + info.browser + info.other);

  await st.clear('cache');
  assert.deepStrictEqual(calls, ['app:cache', 'app:shadercache,cachestorage,indexdb', 'browser:cache', 'browser:shadercache,cachestorage,serviceworkers'], 'sign-ins are not touched');
  let m = await st.clear('models');
  assert.strictEqual(m.count, 2);
  assert.strictEqual((await st.info()).models, 0);
  assert.ok(info.total >= info.cache + info.sessions.bytes, 'total covers all parts');
  assert.ok(info.sessions.snapshots > 3000 && info.sessions.archived > 2000);
  assert.strictEqual(info.sessions.oldCount, 2); // old + running (pinned excluded)

  let r = await st.clear('history');
  assert.strictEqual(r.count, 1);
  info = await st.info();
  assert.strictEqual(info.sessions.history, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(sessions.file(recent.id), 'utf8')).messages.length, 1, 'conversation kept');

  r = await st.clear('old');
  assert.deepStrictEqual(r.removed, [old.id]);
  assert.strictEqual(r.skipped, 1);
  r = await st.clear('all');
  assert.strictEqual((await st.info()).sessions.count, 1, 'running session survives');
});

test('pending GPU cache clear covers the browser partition', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ud-'));
  for (const d of ['GPUCache', 'Partitions/operator-browser/GPUCache', 'Partitions/operator-browser/Cookies']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  assert.strictEqual(clearPendingGpuCache(dir), false, 'nothing scheduled');
  fs.writeFileSync(path.join(dir, '.clear-gpu-cache'), '1');
  assert.strictEqual(clearPendingGpuCache(dir), true);
  assert.ok(!fs.existsSync(path.join(dir, 'GPUCache')) && !fs.existsSync(path.join(dir, 'Partitions/operator-browser/GPUCache')));
  assert.ok(fs.existsSync(path.join(dir, 'Partitions/operator-browser/Cookies')));
});
