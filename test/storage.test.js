'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../src/main/store');
const { Storage } = require('../src/main/storage');

test('storage info and clearing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ud-'));
  fs.mkdirSync(path.join(dir, 'Cache'));
  fs.writeFileSync(path.join(dir, 'Cache', 'blob'), Buffer.alloc(5000));
  const sessions = new SessionStore(dir);
  const mk = (age, extra = {}) => { const s = sessions.create({ cwd: dir }); Object.assign(s, { messages: [{ role: 'user', content: 'x' }], updatedAt: Date.now() - age * 864e5 }, extra); sessions.save(s, true); return s; };
  const recent = mk(1, { checkpoints: { m1: { '/a': { c: 'x'.repeat(3000) } } }, archived: [{ role: 'user', content: 'y'.repeat(2000) }] });
  const old = mk(60);
  const oldPinned = mk(60, { pinned: true });
  const running = mk(90);
  const st = new Storage({ userData: dir, sessions, electronSession: null, isRunning: (id) => id === running.id });

  let info = await st.info();
  assert.strictEqual(info.sessions.count, 4);
  assert.ok(info.cache >= 5000);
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
