'use strict';
// Scheduled tasks: a prompt that runs on its own, on a schedule, in a project's folder.
//
// Schedules are presets (hourly, daily, weekdays, weekly, monthly, once) or a 5-field cron
// expression; presets are stored as their own fields and turned into cron for the math, all in
// local time. A task can run in a new session each time or keep adding to one session, with its own
// model, permission mode and effort. Runs missed while the computer slept or Operator was closed
// run once when it's back (unless turned off). A run that's still going isn't started again.
//
// The Scheduler only decides when; main.js starts the sessions (opts.run) and reports when they end.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KINDS = ['manual', 'once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'cron'];
const MAX_RUNS = 50; // history kept per task
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// ------------------------------------------------------------------ cron

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS },
  { name: 'day of week', min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
];
const MACROS = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };

function parseField(text, f) {
  const set = new Set();
  const val = (s) => {
    const n = f.names ? f.names.indexOf(s.toLowerCase()) : -1;
    const v = n >= 0 ? n + (f.name === 'month' ? 1 : 0) : Number(s);
    if (!/^\d+$/.test(String(s)) && n < 0) throw new Error(`“${s}” isn’t a valid ${f.name}`);
    if (v < f.min || v > f.max) throw new Error(`${f.name} must be ${f.min}–${f.max}, not ${s}`);
    return v;
  };
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`“${part}” has a bad step`);
    let lo, hi;
    if (range === '*') { lo = f.min; hi = f.max; }
    else if (range.includes('-')) { const [a, b] = range.split('-'); lo = val(a); hi = val(b); if (lo > hi) throw new Error(`“${range}” runs backwards`); }
    else { lo = val(range); hi = stepText === undefined ? lo : f.max; }
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  if (f.name === 'day of week' && set.has(7)) { set.delete(7); set.add(0); } // 7 is Sunday too
  return set;
}

/** Parse a 5-field cron expression (or @daily etc.); throws a readable error. */
function parseCron(expr) {
  const src = String(expr || '').trim();
  const parts = (MACROS[src.toLowerCase()] || src).split(/\s+/);
  if (parts.length !== 5) throw new Error('A cron schedule has 5 parts: minute hour day-of-month month day-of-week');
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]));
  return { minute: sets[0], hour: sets[1], dom: sets[2], month: sets[3], dow: sets[4], domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

/** The first time strictly after `after` that matches the cron expression, or null within ~5 years. */
function nextCron(expr, after = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = after.getTime() + 5 * 366 * 86400000;
  // Classic cron: when both day fields are restricted, either one matching is enough.
  const dayOk = (x) => {
    const dom = c.dom.has(x.getDate()), dow = c.dow.has(x.getDay());
    if (c.domAny && c.dowAny) return true;
    if (c.domAny) return dow;
    if (c.dowAny) return dom;
    return dom || dow;
  };
  while (d.getTime() <= limit) {
    if (!c.month.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; }
    if (!dayOk(d)) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }
    if (!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    if (!c.minute.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1, 0, 0); continue; }
    return d;
  }
  return null;
}

// ------------------------------------------------------------------ schedules

const hm = (at) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(at || '09:00'));
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error('Pick a time like 09:00');
  return [+m[1], +m[2]];
};

/** Check and tidy a schedule from the editor; throws a readable error. */
function normalizeSchedule(s = {}) {
  const kind = KINDS.includes(s.kind) ? s.kind : 'daily';
  const out = { kind };
  if (['daily', 'weekdays', 'weekly', 'monthly'].includes(kind)) { hm(s.at); out.at = s.at || '09:00'; }
  if (kind === 'hourly') {
    out.minute = Number(s.minute ?? 0);
    if (!Number.isInteger(out.minute) || out.minute < 0 || out.minute > 59) throw new Error('Minute must be 0–59');
    out.every = Number(s.every ?? 1);
    if (![1, 2, 3, 4, 6, 8, 12].includes(out.every)) throw new Error('Hours between runs must be 1, 2, 3, 4, 6, 8 or 12');
  }
  if (kind === 'weekly') {
    out.days = [...new Set((s.days || []).map(Number))].filter((d) => d >= 0 && d <= 6).sort();
    if (!out.days.length) throw new Error('Pick at least one day');
  }
  if (kind === 'monthly') {
    out.day = Number(s.day ?? 1);
    if (!Number.isInteger(out.day) || out.day < 1 || out.day > 31) throw new Error('Day of the month must be 1–31');
  }
  if (kind === 'once') {
    const t = new Date(s.date);
    if (!s.date || Number.isNaN(t.getTime())) throw new Error('Pick a date and time');
    out.date = s.date;
  }
  if (kind === 'cron') { parseCron(s.cron); out.cron = String(s.cron).trim(); }
  return out;
}

/** The schedule as cron, or null for manual / once. */
function toCron(s) {
  const [h, m] = s.at ? hm(s.at) : [0, 0];
  switch (s.kind) {
    case 'hourly': return `${s.minute ?? 0} ${(s.every || 1) === 1 ? '*' : `*/${s.every}`} * * *`;
    case 'daily': return `${m} ${h} * * *`;
    case 'weekdays': return `${m} ${h} * * 1-5`;
    case 'weekly': return `${m} ${h} * * ${(s.days || [1]).join(',')}`;
    case 'monthly': return `${m} ${h} ${s.day || 1} * *`;
    case 'cron': return s.cron;
    default: return null;
  }
}

/** When the schedule next runs after `after` (a Date), or null. */
function nextRun(s, after = new Date()) {
  if (!s || s.kind === 'manual') return null;
  if (s.kind === 'once') { const t = new Date(s.date); return t > after ? t : null; }
  const expr = toCron(s);
  if (s.kind === 'monthly' && s.day > 28) {
    // "On the 31st" skips shorter months in cron; run on their last day instead.
    const [h, m] = hm(s.at);
    for (let i = 0; i < 14; i++) {
      const y = after.getFullYear(), mo = after.getMonth() + i;
      const last = new Date(y, mo + 1, 0).getDate();
      const t = new Date(y, mo, Math.min(s.day, last), h, m);
      if (t > after) return t;
    }
  }
  return nextCron(expr, after);
}

const time12 = (at) => {
  const [h, m] = hm(at);
  const d = new Date(2000, 0, 1, h, m);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
};
const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');

/** A plain-language description, e.g. "Weekdays at 9:00 AM". */
function describe(s) {
  if (!s) return '';
  switch (s.kind) {
    case 'manual': return 'Only when you run it';
    case 'once': { const t = new Date(s.date); return `Once, ${t.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} at ${t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`; }
    case 'hourly': return (s.every || 1) === 1 ? `Every hour at :${String(s.minute ?? 0).padStart(2, '0')}` : `Every ${s.every} hours at :${String(s.minute ?? 0).padStart(2, '0')}`;
    case 'daily': return `Every day at ${time12(s.at)}`;
    case 'weekdays': return `Weekdays at ${time12(s.at)}`;
    case 'weekly': {
      const days = s.days || [];
      const names = days.length === 7 ? 'Every day' : days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d)) ? 'Weekdays'
        : `Every ${days.length === 1 ? DAY_NAMES[days[0]] : days.map((d) => SHORT_DAYS[d]).join(', ')}`;
      return `${names} at ${time12(s.at)}`;
    }
    case 'monthly': return `Monthly on the ${ordinal(s.day || 1)}${(s.day || 1) > 28 ? ' (or the last day)' : ''} at ${time12(s.at)}`;
    case 'cron': return `Custom: ${s.cron}`;
    default: return '';
  }
}

// ------------------------------------------------------------------ tasks

const TASK_DEFAULTS = {
  name: '', prompt: '', enabled: true,
  schedule: { kind: 'daily', at: '09:00' },
  projectId: null, providerId: null, model: null, mode: 'default', reasoningEffort: 'default',
  sessionMode: 'new', // 'new': a fresh session each run; 'continue': keep adding to one session
  notify: 'always', // 'always' | 'failure' | 'never'
  catchUp: true, // run once after missing runs while asleep or closed
  timeLimitMin: 0, // stop a run after this many minutes (0: no limit)
};

function normalizeTask(t, old = {}) {
  const out = { ...TASK_DEFAULTS, ...old, ...t };
  out.name = String(out.name || '').trim().slice(0, 120);
  out.prompt = String(out.prompt || '').trim();
  if (!out.prompt) throw new Error('Write what the task should do');
  if (!out.name) out.name = out.prompt.split('\n')[0].slice(0, 60);
  out.schedule = normalizeSchedule(out.schedule);
  if (!['default', 'acceptEdits', 'plan', 'bypass'].includes(out.mode)) out.mode = 'default';
  if (!['new', 'continue'].includes(out.sessionMode)) out.sessionMode = 'new';
  if (!['always', 'failure', 'never'].includes(out.notify)) out.notify = 'always';
  out.enabled = !!out.enabled;
  out.catchUp = !!out.catchUp;
  out.timeLimitMin = Math.max(0, Math.min(24 * 60, Math.round(Number(out.timeLimitMin) || 0)));
  return out;
}

class Scheduler {
  /**
   * @param {object} o
   * @param {string} o.dir  settings folder (scheduled-tasks.json lives here)
   * @param {(task, trigger) => Promise<string>} o.run  start a run; resolves with its session id
   * @param {(task, run) => void} [o.stop]  stop a run (time limit)
   * @param {() => void} [o.changed]  the task list or a run changed
   * @param {() => Date} [o.now]
   */
  constructor({ dir, run, stop, changed, now }) {
    this.file = path.join(dir, 'scheduled-tasks.json');
    this.runTask = run;
    this.stopRun = stop || (() => {});
    this.changed = changed || (() => {});
    this.now = now || (() => new Date());
    this.tasks = [];
    this.timer = null;
    try { this.tasks = JSON.parse(fs.readFileSync(this.file, 'utf8')).tasks || []; } catch {}
    // Runs still marked as going belonged to a previous launch.
    for (const t of this.tasks) for (const r of t.runs || []) if (r.status === 'running' || r.status === 'waiting') { r.status = 'stopped'; r.ended ||= r.started; }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ tasks: this.tasks }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Tasks for the interface, with their next run and description. */
  list() {
    return this.tasks.map((t) => ({ ...t, describe: describe(t.schedule), running: (t.runs || []).some((r) => r.status === 'running' || r.status === 'waiting') }));
  }
  get(id) { return this.tasks.find((t) => t.id === id) || null; }

  computeNext(t, after = this.now()) {
    const n = t.enabled ? nextRun(t.schedule, after) : null;
    t.nextRunAt = n ? n.toISOString() : null;
  }

  create(data) {
    const t = normalizeTask(data);
    t.id = 'task_' + crypto.randomBytes(5).toString('hex');
    t.created = this.now().toISOString();
    t.runs = [];
    this.computeNext(t);
    this.tasks.push(t);
    this.save(); this.arm(); this.changed();
    return t;
  }

  update(id, patch) {
    const i = this.tasks.findIndex((t) => t.id === id);
    if (i < 0) throw new Error('That task no longer exists');
    const { id: _, runs, created, lastRunAt, nextRunAt, sessionId, ...rest } = patch || {};
    const t = { ...normalizeTask(rest, this.tasks[i]), id, runs: this.tasks[i].runs, created: this.tasks[i].created, lastRunAt: this.tasks[i].lastRunAt, sessionId: this.tasks[i].sessionId };
    if (t.sessionMode === 'new') delete t.sessionId;
    this.computeNext(t);
    this.tasks[i] = t;
    this.save(); this.arm(); this.changed();
    return t;
  }

  remove(id) {
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.save(); this.arm(); this.changed();
    return true;
  }

  // ---------------------------------------------------------------- running

  start() {
    // Missed while closed: run once if the task allows, then look ahead from now.
    const now = this.now();
    const missed = [];
    for (const t of this.tasks) {
      if (t.enabled && t.nextRunAt && new Date(t.nextRunAt) <= now) {
        if (t.catchUp) missed.push(t);
        else if (t.schedule.kind === 'once') t.enabled = false;
      }
      if (!missed.includes(t)) this.computeNext(t, now);
    }
    this.save();
    for (const t of missed) this.fire(t, 'catch-up');
    this.arm();
  }

  stop() { clearTimeout(this.timer); this.timer = null; }

  // One timer for the soonest task, checked at least every minute (sleep and clock changes).
  arm() {
    clearTimeout(this.timer);
    const now = this.now().getTime();
    const soonest = Math.min(...this.tasks.filter((t) => t.enabled && t.nextRunAt).map((t) => new Date(t.nextRunAt).getTime()), Infinity);
    const wait = Math.max(250, Math.min(60000, soonest - now));
    this.timer = setTimeout(() => this.tick(), wait);
    this.timer.unref?.();
  }

  /** Run whatever is due. Called by the timer and when the computer wakes. */
  tick() {
    const now = this.now();
    for (const t of this.tasks) {
      if (!t.enabled || !t.nextRunAt) continue;
      const due = new Date(t.nextRunAt);
      if (due > now) continue;
      // Long overdue (the computer was asleep): that's a missed run.
      const late = now - due > 5 * 60000;
      if (late && !t.catchUp) { this.computeNext(t, now); continue; }
      this.fire(t, late ? 'catch-up' : 'schedule');
    }
    for (const t of this.tasks) this.checkTimeLimit(t, now);
    this.save();
    this.arm();
  }

  checkTimeLimit(t, now) {
    if (!t.timeLimitMin) return;
    for (const r of t.runs || []) {
      if ((r.status === 'running' || r.status === 'waiting') && now - new Date(r.started) > t.timeLimitMin * 60000) {
        this.stopRun(t, r);
        this.finish(r.sessionId, 'stopped', `Stopped after ${t.timeLimitMin} min`);
      }
    }
  }

  /** Start a task now. trigger: 'schedule' | 'catch-up' | 'manual'. */
  async fire(t, trigger = 'manual') {
    const now = this.now();
    if (trigger !== 'manual') {
      if (t.schedule.kind === 'once') { t.enabled = false; t.nextRunAt = null; } else this.computeNext(t, now);
    }
    const busy = (t.runs || []).find((r) => r.status === 'running' || r.status === 'waiting');
    t.runs ||= [];
    if (busy) {
      t.runs.unshift({ id: crypto.randomBytes(4).toString('hex'), started: now.toISOString(), ended: now.toISOString(), status: 'skipped', trigger, note: 'The previous run was still going' });
      t.runs.length = Math.min(t.runs.length, MAX_RUNS);
      this.save(); this.changed();
      return null;
    }
    const run = { id: crypto.randomBytes(4).toString('hex'), started: now.toISOString(), status: 'running', trigger };
    t.runs.unshift(run);
    t.runs.length = Math.min(t.runs.length, MAX_RUNS);
    t.lastRunAt = run.started;
    this.save(); this.changed();
    try {
      run.sessionId = await this.runTask(t, trigger);
      if (t.sessionMode === 'continue') t.sessionId = run.sessionId;
    } catch (e) {
      run.status = 'error'; run.ended = this.now().toISOString(); run.note = e.message || String(e);
    }
    this.save(); this.changed(); this.arm();
    return run;
  }

  /** The run in this session (if any) and its task. */
  runFor(sessionId) {
    for (const t of this.tasks) {
      const r = (t.runs || []).find((x) => x.sessionId === sessionId && (x.status === 'running' || x.status === 'waiting'));
      if (r) return { task: t, run: r };
    }
    return null;
  }

  /** A run's session needs approval ('waiting'), or went back to work ('running'). */
  setWaiting(sessionId, waiting) {
    const f = this.runFor(sessionId);
    if (!f) return null;
    f.run.status = waiting ? 'waiting' : 'running';
    this.save(); this.changed();
    return f;
  }

  /** A run ended: status 'done' | 'error' | 'stopped'. Returns { task, run } or null. */
  finish(sessionId, status, note) {
    const f = this.runFor(sessionId);
    if (!f) return null;
    f.run.status = status;
    f.run.ended = this.now().toISOString();
    if (note) f.run.note = String(note).slice(0, 500);
    this.save(); this.changed();
    return f;
  }
}

module.exports = { Scheduler, parseCron, nextCron, nextRun, normalizeSchedule, normalizeTask, describe, toCron, KINDS };
