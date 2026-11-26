'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Scheduler, nextCron, nextRun, normalizeSchedule, describe, parseCron } = require('../src/main/scheduler.js');

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const fmt = (d) => d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
// 2026-11-25 is a Wednesday.
const WED = at(2026, 11, 25, 10, 0);

test('presets: next run in local time', () => {
  const n = (s, after = WED) => fmt(nextRun(normalizeSchedule(s), after));
  assert.strictEqual(n({ kind: 'daily', at: '09:00' }), '2026-11-26 09:00');
  assert.strictEqual(n({ kind: 'daily', at: '10:30' }), '2026-11-25 10:30');
  assert.strictEqual(n({ kind: 'weekdays', at: '09:00' }, at(2026, 11, 27, 12)), '2026-11-30 09:00'); // Fri noon -> Mon
  assert.strictEqual(n({ kind: 'weekly', days: [1, 3], at: '17:00' }), '2026-11-25 17:00');
  assert.strictEqual(n({ kind: 'weekly', days: [1], at: '09:00' }), '2026-11-30 09:00');
  assert.strictEqual(n({ kind: 'hourly', minute: 15 }), '2026-11-25 10:15');
  assert.strictEqual(n({ kind: 'hourly', minute: 0, every: 6 }), '2026-11-25 12:00');
  assert.strictEqual(n({ kind: 'monthly', day: 1, at: '08:00' }), '2026-12-01 08:00');
  assert.strictEqual(n({ kind: 'monthly', day: 31, at: '09:00' }), '2026-11-30 09:00'); // short month: last day
  assert.strictEqual(n({ kind: 'monthly', day: 31, at: '09:00' }, at(2027, 2, 1)), '2027-02-28 09:00');
  assert.strictEqual(n({ kind: 'once', date: at(2026, 12, 1, 9).toISOString() }), '2026-12-01 09:00');
  assert.strictEqual(nextRun(normalizeSchedule({ kind: 'once', date: at(2026, 1, 1).toISOString() }), WED), null);
  assert.strictEqual(nextRun({ kind: 'manual' }, WED), null);
});

test('cron: lists, ranges, steps, names, macros and the day-field OR rule', () => {
  assert.strictEqual(fmt(nextCron('*/20 9-17 * * mon-fri', WED)), '2026-11-25 10:20');
  assert.strictEqual(fmt(nextCron('0 0 29 2 *', WED)), '2028-02-29 00:00');
  assert.strictEqual(fmt(nextCron('@weekly', WED)), '2026-11-29 00:00');
  assert.strictEqual(fmt(nextCron('30 8 1 * 5', WED)), '2026-11-27 08:30'); // 1st of the month OR Friday
  assert.strictEqual(fmt(nextCron('0 12 * dec 7', WED)), '2026-12-06 12:00'); // 7 = Sunday
  assert.strictEqual(fmt(nextCron('5,35 */4 * * *', WED)), '2026-11-25 12:05');
  for (const [bad, msg] of [['61 * * * *', /minute must be 0–59/], ['* * *', /5 parts/], ['0 9 * * funday', /isn’t a valid day of week/], ['5-1 * * * *', /backwards/], ['*/0 * * * *', /bad step/]]) {
    assert.throws(() => parseCron(bad), msg, bad);
  }
});

test('descriptions read naturally', () => {
  assert.match(describe({ kind: 'weekdays', at: '09:00' }), /^Weekdays at 9:00/);
  assert.match(describe({ kind: 'weekly', days: [1, 3, 5], at: '17:30' }), /^Every Mon, Wed, Fri at 5:30/);
  assert.match(describe({ kind: 'weekly', days: [2], at: '09:00' }), /^Every Tuesday/);
  assert.strictEqual(describe({ kind: 'hourly', minute: 5, every: 1 }), 'Every hour at :05');
  assert.match(describe({ kind: 'monthly', day: 31, at: '09:00' }), /31st \(or the last day\)/);
  assert.strictEqual(describe({ kind: 'cron', cron: '0 * * * *' }), 'Custom: 0 * * * *');
});

function make(now, opts = {}) {
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'op-sched-'));
  const clock = { now };
  const started = [];
  const stopped = [];
  let n = 0;
  const s = new Scheduler({
    dir, now: () => clock.now,
    run: async (t, trigger) => { if (opts.fail) throw new Error('no provider'); started.push({ id: t.id, trigger }); return t.sessionMode === 'continue' && t.sessionId ? t.sessionId : `s${++n}`; },
    stop: (t, r) => stopped.push(r.sessionId),
  });
  return { s, clock, started, stopped, dir };
}

test('tasks: validated, saved privately, and run when due', async () => {
  const { s, clock, started, dir } = make(WED);
  assert.throws(() => s.create({ prompt: '  ' }), /Write what the task should do/);
  assert.throws(() => s.create({ prompt: 'x', schedule: { kind: 'weekly', days: [], at: '09:00' } }), /at least one day/);
  const t = s.create({ prompt: 'Summarize commits\nand more', schedule: { kind: 'daily', at: '10:30' }, mode: 'nonsense' });
  assert.strictEqual(t.name, 'Summarize commits');
  assert.strictEqual(t.mode, 'default');
  assert.strictEqual(fmt(new Date(t.nextRunAt)), '2026-11-25 10:30');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(dir, 'scheduled-tasks.json')).mode & 0o777, 0o600);
  clock.now = at(2026, 11, 25, 10, 30, 5);
  s.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(started, [{ id: t.id, trigger: 'schedule' }]);
  assert.strictEqual(fmt(new Date(s.get(t.id).nextRunAt)), '2026-11-26 10:30');
  assert.strictEqual(s.get(t.id).runs[0].status, 'running');
  // Approval, then finished.
  assert.ok(s.setWaiting('s1', true)); assert.strictEqual(s.get(t.id).runs[0].status, 'waiting');
  s.setWaiting('s1', false);
  const f = s.finish('s1', 'done');
  assert.strictEqual(f.run.status, 'done'); assert.ok(f.run.ended);
  assert.strictEqual(s.finish('s1', 'done'), null); // only once
  s.stop();
});

test('a run still going is skipped, not started twice', async () => {
  const { s, started } = make(WED);
  const t = s.create({ prompt: 'x', schedule: { kind: 'manual' } });
  await s.fire(t, 'manual');
  const r = await s.fire(t, 'manual');
  assert.strictEqual(r, null);
  assert.strictEqual(started.length, 1);
  assert.strictEqual(s.get(t.id).runs[0].status, 'skipped');
  s.stop();
});

test('missed runs: run once on start if allowed, otherwise skipped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-sched-'));
  const a = make(WED, { dir });
  const keep = a.s.create({ prompt: 'catch up', schedule: { kind: 'daily', at: '11:00' }, catchUp: true });
  const skip = a.s.create({ prompt: 'skip it', schedule: { kind: 'daily', at: '11:00' }, catchUp: false });
  const once = a.s.create({ prompt: 'one time', schedule: { kind: 'once', date: at(2026, 11, 25, 12).toISOString() }, catchUp: false });
  a.s.stop();
  // Operator was closed for two days.
  const b = make(at(2026, 11, 27, 15), { dir });
  b.s.start();
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(b.started.map((x) => [x.id, x.trigger]), [[keep.id, 'catch-up']]);
  assert.strictEqual(fmt(new Date(b.s.get(keep.id).nextRunAt)), '2026-11-28 11:00');
  assert.strictEqual(fmt(new Date(b.s.get(skip.id).nextRunAt)), '2026-11-28 11:00');
  assert.strictEqual(b.s.get(once.id).enabled, false);
  // Asleep past a run time: tick() sees it late.
  b.s.finish('s1', 'done');
  b.clock.now = at(2026, 11, 28, 13);
  b.s.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(b.started.slice(1).map((x) => x.trigger), ['catch-up']); // `skip` didn't run
  b.s.stop();
});

test('runs left going by a previous launch are marked stopped; time limits stop runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-sched-'));
  const a = make(WED, { dir });
  const t = a.s.create({ prompt: 'x', schedule: { kind: 'manual' }, timeLimitMin: 5 });
  await a.s.fire(t, 'manual');
  a.clock.now = at(2026, 11, 25, 10, 6);
  a.s.tick();
  assert.deepStrictEqual(a.stopped, ['s1']);
  assert.strictEqual(a.s.get(t.id).runs[0].status, 'stopped');
  assert.match(a.s.get(t.id).runs[0].note, /5 min/);
  await a.s.fire(t, 'manual');
  a.s.stop();
  const b = make(WED, { dir });
  assert.strictEqual(b.s.get(t.id).runs[0].status, 'stopped');
  b.s.stop();
});

test('continue mode reuses its session; a failed start is recorded', async () => {
  const { s } = make(WED);
  const t = s.create({ prompt: 'x', schedule: { kind: 'manual' }, sessionMode: 'continue' });
  await s.fire(t, 'manual'); s.finish('s1', 'done');
  await s.fire(s.get(t.id), 'manual');
  assert.strictEqual(s.get(t.id).runs[0].sessionId, 's1');
  s.stop();
  const bad = make(WED, { fail: true });
  const t2 = bad.s.create({ prompt: 'x', schedule: { kind: 'manual' } });
  const r = await bad.s.fire(t2, 'manual');
  assert.strictEqual(r.status, 'error'); assert.strictEqual(r.note, 'no provider');
  bad.s.stop();
});
