'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ConfigStore } = require('../src/main/store');
const { Projects, DEFAULT_ID } = require('../src/main/projects');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'op-proj-'));

test('a Default project always exists, first, using the last workspace', () => {
  const dir = tmp();
  const cfg = new ConfigStore(dir, null);
  cfg.update({ lastWorkspace: '/work/old' });
  const pr = new Projects(cfg, { home: '/home/me' });
  assert.deepStrictEqual(pr.list().map((p) => [p.id, p.name, p.cwd, p.isDefault]), [[DEFAULT_ID, 'Default', '/work/old', true]]);
  // Survives a restart, and a whole-config save from Settings can't drop it.
  const again = new Projects(new ConfigStore(dir, null), { home: '/home/me' });
  assert.strictEqual(again.list().length, 1);
  assert.throws(() => again.remove(DEFAULT_ID), /can't be removed/);
});

test('create, find by folder, rename, change folder, collapse and remove', () => {
  const cfg = new ConfigStore(tmp(), null);
  const pr = new Projects(cfg, { home: '/home/me' });
  const a = pr.create({ cwd: '/src/app' });
  assert.strictEqual(a.name, 'app');
  assert.strictEqual(pr.forCwd('/src/app/').id, a.id, 'same folder reuses the project');
  const b = pr.forCwd('/src/lib');
  assert.notStrictEqual(b.id, a.id);
  pr.update(a.id, { name: '  My App ', cwd: '/src/app2', collapsed: true, id: 'hijack' });
  assert.deepStrictEqual({ ...pr.get(a.id), createdAt: 0 }, { id: a.id, name: 'My App', cwd: '/src/app2', collapsed: true, createdAt: 0 });
  // Sessions follow their project; unknown or missing projects mean Default.
  assert.strictEqual(pr.forSession({ projectId: a.id }).cwd, '/src/app2');
  assert.strictEqual(pr.forSession({}).id, DEFAULT_ID);
  pr.remove(a.id);
  assert.strictEqual(pr.forSession({ projectId: a.id }).id, DEFAULT_ID);
  assert.deepStrictEqual(pr.list().map((p) => p.id), [DEFAULT_ID, b.id]);
});
