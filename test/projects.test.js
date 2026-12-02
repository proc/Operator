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

test('a project whose folder is gone is marked missing and can be pointed at another folder', () => {
  const { folderExists, missingFolderMessage, nearestExisting } = require('../src/main/projects');
  const home = tmp();
  const cfg = new ConfigStore(tmp(), null);
  const pr = new Projects(cfg, { home });
  const dir = path.join(tmp(), 'app');
  fs.mkdirSync(dir);
  const a = pr.create({ cwd: dir });
  assert.strictEqual(pr.isMissing(a), false);
  assert.strictEqual(pr.list().find((p) => p.id === a.id).missing, undefined);

  fs.rmSync(dir, { recursive: true });
  assert.strictEqual(folderExists(dir), false);
  assert.strictEqual(pr.isMissing(pr.get(a.id)), true);
  assert.strictEqual(pr.list().find((p) => p.id === a.id).missing, true);
  assert.strictEqual(pr.list()[0].missing, undefined, 'other projects are untouched');
  assert.match(missingFolderMessage(dir, a.name), /“app” no longer exists: .*app\. Choose a different folder/);
  assert.strictEqual(nearestExisting(path.join(dir, 'deep', 'er')), path.dirname(dir), 'the picker starts in the closest folder that is left');

  // A file where the folder was is still not a workspace.
  fs.writeFileSync(dir, 'x');
  assert.strictEqual(folderExists(dir), false);
  assert.throws(() => pr.relocate(a.id, dir), /isn’t a folder/);
  // The new folder has to exist; a failed attempt leaves the project as it was.
  assert.throws(() => pr.relocate(a.id, path.join(home, 'nope')), /doesn’t exist/);
  assert.throws(() => pr.relocate(a.id, 'relative/path'), /full path/);
  assert.throws(() => pr.relocate('p-unknown', home), /Project not found/);
  assert.strictEqual(pr.get(a.id).cwd, dir);

  // Re-pointing keeps the project (id, name) and its sessions follow it; `~` is the home folder.
  fs.mkdirSync(path.join(home, 'moved'));
  const moved = pr.relocate(a.id, '~/moved');
  assert.deepStrictEqual([moved.id, moved.name, moved.cwd], [a.id, 'app', path.join(home, 'moved')]);
  assert.strictEqual(pr.forSession({ projectId: a.id }).cwd, path.join(home, 'moved'));
  assert.strictEqual(pr.list().find((p) => p.id === a.id).missing, undefined);
});
