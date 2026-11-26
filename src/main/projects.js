'use strict';
// Projects group sessions in the sidebar. Each project has one workspace folder that every session
// in it works in. Sessions without a project (or whose project was removed) belong to the Default
// project. Projects live in config.json as `projects`, with the Default project always first.
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_ID = 'default';

class Projects {
  /** @param {{get():object, update(patch:object):any}} config */
  constructor(config, { home = os.homedir() } = {}) {
    this.config = config;
    this.home = home;
    this.ensure();
  }

  ensure() {
    const cfg = this.config.get();
    let list = Array.isArray(cfg.projects) ? cfg.projects.filter((p) => p && p.id && p.cwd) : [];
    let changed = !Array.isArray(cfg.projects) || list.length !== cfg.projects.length;
    if (!list.some((p) => p.id === DEFAULT_ID)) {
      list = [{ id: DEFAULT_ID, name: 'Default', cwd: cfg.lastWorkspace || this.home, createdAt: Date.now() }, ...list];
      changed = true;
    } else if (list[0].id !== DEFAULT_ID) {
      list = [list.find((p) => p.id === DEFAULT_ID), ...list.filter((p) => p.id !== DEFAULT_ID)];
      changed = true;
    }
    if (changed) this.config.update({ projects: list });
  }

  list() { return this.config.get().projects.map((p) => ({ ...p, isDefault: p.id === DEFAULT_ID })); }
  get(id) { return this.config.get().projects.find((p) => p.id === id) || null; }
  default() { return this.get(DEFAULT_ID); }
  /** The project a session belongs to: its own, or Default when it has none or it was removed. */
  forSession(s) { return (s?.projectId && this.get(s.projectId)) || this.default(); }
  byCwd(cwd) {
    const want = path.resolve(cwd);
    return this.config.get().projects.find((p) => path.resolve(p.cwd) === want) || null;
  }

  create({ name, cwd }) {
    if (!cwd) throw new Error('A project needs a workspace folder.');
    const p = { id: `p-${crypto.randomBytes(4).toString('hex')}`, name: (name || '').trim() || path.basename(cwd) || cwd, cwd, createdAt: Date.now() };
    this.config.update({ projects: [...this.config.get().projects, p] });
    return p;
  }

  /** The project for a folder, creating one named after it if there isn't one. */
  forCwd(cwd) { return this.byCwd(cwd) || this.create({ cwd }); }

  update(id, patch) {
    const allowed = {};
    if (typeof patch.name === 'string' && patch.name.trim()) allowed.name = patch.name.trim();
    if (typeof patch.cwd === 'string' && patch.cwd) allowed.cwd = patch.cwd;
    if (typeof patch.collapsed === 'boolean') allowed.collapsed = patch.collapsed;
    const list = this.config.get().projects.map((p) => (p.id === id ? { ...p, ...allowed } : p));
    if (!list.some((p) => p.id === id)) throw new Error('Project not found');
    this.config.update({ projects: list });
    return this.get(id);
  }

  /** Removes a project (never its folder). Its sessions fall back to the Default project. */
  remove(id) {
    if (id === DEFAULT_ID) throw new Error("The Default project can't be removed.");
    this.config.update({ projects: this.config.get().projects.filter((p) => p.id !== id) });
    return true;
  }
}

module.exports = { Projects, DEFAULT_ID };
