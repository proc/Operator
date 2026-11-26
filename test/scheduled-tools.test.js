'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Scheduler } = require('../src/main/scheduler.js');
const { makeScheduledTools, parseTime, parseDays } = require('../src/main/tools/scheduled.js');
const { decide } = require('../src/main/permissions.js');

function setup(mode = 'default') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-stools-'));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'op-proj-'));
  const list = [{ id: 'default', name: 'Default', cwd: dir }, { id: 'p-web', name: 'Website', cwd: proj }];
  const projects = {
    list: () => list.map((p) => ({ ...p, isDefault: p.id === 'default' })),
    get: (id) => list.find((p) => p.id === id) || null,
    forSession: (s) => list.find((p) => p.id === s.projectId) || list[0],
    forCwd: (cwd) => { const p = { id: 'p-new', name: path.basename(cwd), cwd }; list.push(p); return p; },
  };
  const started = [];
  const scheduler = new Scheduler({ dir, run: async (t) => { started.push(t.id); return 'sess1'; } });
  const session = { id: 's', mode, cwd: proj, projectId: 'p-web', providerId: 'prov', model: 'm1', reasoningEffort: 'high' };
  const tools = Object.fromEntries(makeScheduledTools({ scheduler, projects, getConfig: () => ({ activeProviderId: 'prov' }), session }).map((t) => [t.name, t]));
  return { scheduler, tools, session, started, proj, dir };
}

test('times and days in the forms models write', () => {
  assert.strictEqual(parseTime('9am'), '09:00');
  assert.strictEqual(parseTime('5:30 pm'), '17:30');
  assert.strictEqual(parseTime('12am'), '00:00');
  assert.strictEqual(parseTime('17:05'), '17:05');
  assert.throws(() => parseTime('25:00'), /out of range/);
  assert.deepStrictEqual(parseDays(['Mon', 'wednesday', 'fri']), [1, 3, 5]);
  assert.deepStrictEqual(parseDays('weekends'), [0, 6]);
  assert.throws(() => parseDays(['blursday']), /isn’t a day/);
});

test('scheduling needs approval (except Bypass), is refused in Plan, and is never a standing rule', () => {
  const tool = { name: 'create_scheduled_task', kind: 'schedule' };
  const rules = [{ tool: 'create_scheduled_task' }];
  assert.strictEqual(decide({ mode: 'default', tool, args: {}, cwd: '/', sessionRules: rules }), 'ask');
  assert.strictEqual(decide({ mode: 'acceptEdits', tool, args: {}, cwd: '/', sessionRules: [] }), 'ask');
  assert.strictEqual(decide({ mode: 'plan', tool, args: {}, cwd: '/', sessionRules: [] }), 'deny');
  assert.strictEqual(decide({ mode: 'bypass', tool, args: {}, cwd: '/', sessionRules: [] }), 'allow');
  assert.strictEqual(decide({ mode: 'default', tool: { name: 'list_scheduled_tasks', kind: 'read' }, args: {}, cwd: '/', sessionRules: [] }), 'allow');
});

test('create: preview, then a task with this session’s project, model and mode', async () => {
  const { tools, scheduler } = setup('acceptEdits');
  const args = { name: 'Morning catch-up', prompt: 'Summarize yesterday’s commits.', schedule: 'weekly', days: ['mon', 'thu'], time: '9am' };
  const pv = (await tools.create_scheduled_task.preview(args)).schedule;
  assert.strictEqual(pv.action, 'create');
  assert.match(pv.describe, /Every Mon, Thu at 9:00/);
  assert.strictEqual(pv.next.length, 3);
  assert.match(pv.project, /^Website/);
  assert.strictEqual(scheduler.tasks.length, 0); // nothing saved by a preview
  const r = await tools.create_scheduled_task.run(args);
  assert.match(r.content, /Created scheduled task “Morning catch-up”/);
  const t = scheduler.tasks[0];
  assert.strictEqual(t.projectId, 'p-web');
  assert.strictEqual(t.mode, 'acceptEdits');
  assert.strictEqual(t.model, 'm1');
  assert.strictEqual(t.providerId, 'prov');
  assert.strictEqual(t.reasoningEffort, 'high');
  assert.deepStrictEqual(t.schedule, { kind: 'weekly', at: '09:00', days: [1, 4] });
});

test('a task can’t get more permissions than the session making it', async () => {
  const { tools } = setup('default');
  await assert.rejects(tools.create_scheduled_task.preview({ name: 'x', prompt: 'y', schedule: 'daily', permission_mode: 'bypass' }), /more than this session has/);
  await assert.rejects(tools.create_scheduled_task.run({ name: 'x', prompt: 'y', schedule: 'daily', permission_mode: 'acceptEdits' }), /more than this session has/);
  // A Bypass session schedules with Auto-edit unless asked otherwise.
  const b = setup('bypass');
  await b.tools.create_scheduled_task.run({ name: 'x', prompt: 'y', schedule: 'daily' });
  assert.strictEqual(b.scheduler.tasks[0].mode, 'acceptEdits');
});

test('projects by name or folder; unknown ones are refused', async () => {
  const { tools, scheduler, dir } = setup();
  await tools.create_scheduled_task.run({ name: 'a', prompt: 'p', schedule: 'manual', project: 'default' });
  assert.strictEqual(scheduler.tasks[0].projectId, 'default');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'op-other-'));
  await tools.create_scheduled_task.run({ name: 'b', prompt: 'p', schedule: 'manual', project: folder });
  assert.strictEqual(scheduler.tasks[1].projectId, 'p-new');
  await assert.rejects(tools.create_scheduled_task.preview({ name: 'c', prompt: 'p', schedule: 'manual', project: 'Nope' }), /No project or folder called “Nope”/);
  assert.ok(dir);
});

test('update, pause, run and delete by id or name; list shows them', async () => {
  const { tools, scheduler, started } = setup();
  await tools.create_scheduled_task.run({ name: 'Nightly tests', prompt: 'Run the tests.', schedule: 'daily', time: '02:00' });
  const id = scheduler.tasks[0].id;
  const pv = (await tools.update_scheduled_task.preview({ task_id: 'nightly tests', time: '03:30' })).schedule;
  assert.deepStrictEqual(pv.changed, ['schedule']);
  assert.match(pv.describe, /3:30/);
  await tools.update_scheduled_task.run({ task_id: id, time: '03:30', enabled: false });
  assert.deepStrictEqual(scheduler.tasks[0].schedule, { kind: 'daily', at: '03:30' });
  assert.strictEqual(scheduler.tasks[0].enabled, false);
  assert.strictEqual(scheduler.tasks[0].nextRunAt, null);
  const listed = await tools.list_scheduled_tasks.run({ include_prompts: true });
  assert.match(listed.content, /Nightly tests.*paused/); assert.match(listed.content, /Prompt: Run the tests\./);
  const ran = await tools.run_scheduled_task.run({ task_id: id });
  assert.match(ran.content, /Started “Nightly tests”/); assert.deepStrictEqual(started, [id]);
  await assert.rejects(tools.delete_scheduled_task.run({ task_id: 'nope' }), /No scheduled task/);
  await tools.delete_scheduled_task.run({ task_id: id });
  assert.strictEqual(scheduler.tasks.length, 0);
  assert.strictEqual((await tools.list_scheduled_tasks.run({})).content, 'No scheduled tasks yet.');
  scheduler.stop();
});
