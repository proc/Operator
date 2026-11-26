'use strict';
// Tools that let the agent manage scheduled tasks (src/main/scheduler.js), like Claude Code's.
//
// A scheduled task runs later with nobody watching, so:
//  - creating, changing, deleting or running one is its own permission kind ('schedule'): the user
//    approves each call (shown with the schedule, next runs, folder and permissions), except in
//    Bypass mode; Plan mode refuses it; and an approval never becomes a standing rule;
//  - a task can't get more permissions than the session creating it (an agent in Ask mode can't
//    schedule itself a Bypass job); the user can raise them in the Scheduled window;
//  - sub-agents don't get these tools.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeSchedule, nextRun, describe } = require('../scheduler');

const RANK = { plan: 0, default: 1, acceptEdits: 2, bypass: 3 };
const MODE_NAMES = { plan: 'Plan (read-only)', default: 'Ask before edits', acceptEdits: 'Edit automatically', bypass: 'Bypass permissions' };
const DAY_WORDS = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };

/** "9", "9am", "9:30 pm", "17:05" -> "HH:MM". */
function parseTime(v) {
  if (v == null || v === '') return undefined;
  const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*$/i.exec(String(v));
  if (!m) throw new Error(`time “${v}” isn’t a time like 09:00 or 5:30pm`);
  let h = +m[1];
  const min = +(m[2] || 0);
  const ap = (m[3] || '').toLowerCase()[0];
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  if (h > 23 || min > 59) throw new Error(`time “${v}” is out of range`);
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function parseDays(v) {
  if (v == null) return undefined;
  const list = Array.isArray(v) ? v : String(v).split(/[\s,]+/);
  const out = new Set();
  for (const d of list) {
    const k = String(d).trim().toLowerCase();
    if (!k) continue;
    if (k === 'weekdays') { [1, 2, 3, 4, 5].forEach((x) => out.add(x)); continue; }
    if (k === 'weekends') { out.add(0); out.add(6); continue; }
    if (/^\d$/.test(k)) { out.add(+k % 7); continue; }
    if (!(k in DAY_WORDS)) throw new Error(`“${d}” isn’t a day of the week`);
    out.add(DAY_WORDS[k]);
  }
  return [...out].sort();
}

/** Local "2026-11-26 09:00" or an ISO time -> ISO string. */
function parseWhen(v) {
  if (!v) return undefined;
  const s = String(v).trim();
  const t = new Date(/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(:\d{2})?$/.test(s) ? s.replace(' ', 'T') : s);
  if (Number.isNaN(t.getTime())) throw new Error(`run_at “${v}” isn’t a date and time like 2026-11-26 09:00`);
  return t.toISOString();
}

/** The tool's schedule fields -> a scheduler schedule (undefined when none were given). */
function scheduleFrom(a, old) {
  const given = ['schedule', 'time', 'days', 'minute', 'every_hours', 'day_of_month', 'run_at', 'cron'].some((k) => a[k] != null);
  if (!given) return undefined;
  let kind = a.schedule || (a.cron ? 'cron' : a.run_at ? 'once' : old?.kind) || 'daily';
  if (kind === 'custom') kind = 'cron';
  const base = old && old.kind === kind ? old : {};
  return normalizeSchedule({
    ...base, kind,
    ...(a.time != null ? { at: parseTime(a.time) } : {}),
    ...(a.days != null ? { days: parseDays(a.days) } : {}),
    ...(a.minute != null ? { minute: Number(a.minute) } : {}),
    ...(a.every_hours != null ? { every: Number(a.every_hours) } : {}),
    ...(a.day_of_month != null ? { day: Number(a.day_of_month) } : {}),
    ...(a.run_at != null ? { date: parseWhen(a.run_at) } : {}),
    ...(a.cron != null ? { cron: String(a.cron) } : {}),
  });
}

const SCHEDULE_PROPS = {
  schedule: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'hourly', 'monthly', 'once', 'cron', 'manual'], description: 'How often. daily/weekdays/weekly/monthly use `time`; weekly also `days`; hourly uses `minute` and `every_hours`; monthly uses `day_of_month`; once uses `run_at`; cron uses `cron`; manual only runs when the user runs it.' },
  time: { type: 'string', description: 'Local time of day, e.g. "09:00" or "5:30pm"' },
  days: { type: 'array', items: { type: 'string' }, description: 'For weekly: days like ["mon","wed"] (or "weekdays"/"weekends")' },
  minute: { type: 'integer', description: 'For hourly: minute past the hour (0-59)' },
  every_hours: { type: 'integer', enum: [1, 2, 3, 4, 6, 8, 12], description: 'For hourly: hours between runs (default 1)' },
  day_of_month: { type: 'integer', description: 'For monthly: 1-31 (29-31 fall back to the last day of shorter months)' },
  run_at: { type: 'string', description: 'For once: local date and time, e.g. "2026-11-26 09:00"' },
  cron: { type: 'string', description: 'For cron: a 5-field cron expression in local time, e.g. "0 9 * * 1-5"' },
};
const OPTION_PROPS = {
  project: { type: 'string', description: 'Project name or folder path the task works in. Default: this session’s project.' },
  model: { type: 'string', description: 'Model id. Default: the provider’s default model.' },
  permission_mode: { type: 'string', enum: ['plan', 'default', 'acceptEdits', 'bypass'], description: 'Permissions for runs. Can’t be more than this session’s current mode. Runs needing approval wait for the user. Default: this session’s mode, but plan for report-only prompts is a good choice.' },
  session_mode: { type: 'string', enum: ['new', 'continue'], description: '"new": a fresh session each run (default); "continue": keep adding to one session so it remembers earlier runs' },
  notify: { type: 'string', enum: ['always', 'failure', 'never'], description: 'Desktop notifications (default always)' },
  catch_up: { type: 'boolean', description: 'Run once after missed runs (computer asleep or Operator closed). Default true.' },
  time_limit_minutes: { type: 'integer', description: 'Stop a run after this many minutes (0: no limit)' },
  enabled: { type: 'boolean', description: 'false to create it paused / pause it' },
};

function makeScheduledTools({ scheduler, projects, getConfig, session }) {
  const home = os.homedir();
  const tilde = (p) => (p && p.startsWith(home) ? '~' + p.slice(home.length) : p);
  const projectName = (id) => { const p = id && projects.get(id); return p ? `${p.name} (${tilde(p.cwd)})` : 'Default'; };

  // A project from a name or a folder. Folders that aren't a project yet become one when it runs.
  function resolveProject(v) {
    if (!v) { const p = projects.forSession(session); return { id: p.id, label: `${p.name} (${tilde(p.cwd)})` }; }
    const s = String(v).trim();
    const byName = projects.list().find((p) => p.name.toLowerCase() === s.toLowerCase());
    if (byName) return { id: byName.id, label: `${byName.name} (${tilde(byName.cwd)})` };
    const dir = path.resolve(session.cwd || home, s.replace(/^~(?=$|\/)/, home));
    const byDir = projects.list().find((p) => path.resolve(p.cwd) === dir);
    if (byDir) return { id: byDir.id, label: `${byDir.name} (${tilde(byDir.cwd)})` };
    let isDir = false;
    try { isDir = fs.statSync(dir).isDirectory(); } catch {}
    if (!isDir) throw new Error(`No project or folder called “${s}”. Projects: ${projects.list().map((p) => p.name).join(', ')}`);
    return { cwd: dir, label: `${path.basename(dir)} (${tilde(dir)}, new project)` };
  }

  function checkMode(mode) {
    const cur = session.mode || 'default';
    if (RANK[mode] > RANK[cur]) {
      throw new Error(`permission_mode "${mode}" is more than this session has ("${cur}"). Use "${cur}" or less; the user can raise it in Scheduled (sidebar) if they want.`);
    }
    return mode;
  }

  // Build the task fields from the arguments (old: the task being changed).
  function build(a, old) {
    const out = {};
    if (a.name != null) out.name = String(a.name);
    if (a.prompt != null) out.prompt = String(a.prompt);
    const sch = scheduleFrom(a, old?.schedule);
    if (sch) out.schedule = sch;
    if (a.project != null || !old) out._project = resolveProject(a.project);
    if (a.model != null) out.model = String(a.model) || null;
    if (a.permission_mode != null || !old) out.mode = checkMode(a.permission_mode || (session.mode === 'bypass' ? 'acceptEdits' : session.mode || 'default'));
    if (a.session_mode != null) out.sessionMode = a.session_mode;
    if (a.notify != null) out.notify = a.notify;
    if (a.catch_up != null) out.catchUp = !!a.catch_up;
    if (a.time_limit_minutes != null) out.timeLimitMin = Number(a.time_limit_minutes) || 0;
    if (a.enabled != null) out.enabled = !!a.enabled;
    if (!old) {
      out.providerId = session.providerId || getConfig().activeProviderId;
      if (!out.model && session.model) out.model = session.model;
      out.reasoningEffort = session.reasoningEffort || 'default';
    }
    return out;
  }

  const findTask = (id) => {
    const s = String(id || '').trim();
    const t = scheduler.get(s) || scheduler.tasks.find((x) => x.name.toLowerCase() === s.toLowerCase());
    if (!t) throw new Error(`No scheduled task “${s}”. Use list_scheduled_tasks to see them.`);
    return t;
  };

  const nextTimes = (sch, n = 3) => {
    const out = []; let after = new Date();
    for (let i = 0; i < n; i++) { const x = nextRun(sch, after); if (!x) break; out.push(x.toISOString()); after = x; }
    return out;
  };
  const fmt = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  // What the approval prompt shows.
  function card(action, t, changes) {
    return {
      schedule: {
        action, name: t.name, prompt: t.prompt, describe: describe(t.schedule), next: t.enabled === false ? [] : nextTimes(t.schedule),
        project: t._project?.label || changes?._project?.label || projectName(t.projectId), mode: MODE_NAMES[t.mode] || t.mode, model: t.model || 'Provider default',
        sessionMode: t.sessionMode === 'continue' ? 'Keeps adding to one session' : 'A new session each run', enabled: t.enabled !== false,
        changed: changes ? Object.keys(changes).filter((k) => k !== '_project' || changes._project).map((k) => k.replace(/^_/, '')) : null,
      },
    };
  }

  // Apply a resolved project: an existing one, or create it from the folder.
  const applyProject = (fields) => {
    const p = fields._project;
    delete fields._project;
    if (p) fields.projectId = p.id || projects.forCwd(p.cwd).id;
    return fields;
  };

  const summary = (t) => `“${t.name}” (${t.id}): ${describe(t.schedule)}${t.enabled ? (t.nextRunAt ? `, next ${fmt(t.nextRunAt)}` : '') : ', paused'}. Project: ${projectName(t.projectId)}. Permissions: ${MODE_NAMES[t.mode]}. ${t.sessionMode === 'continue' ? 'Keeps adding to one session.' : 'New session each run.'}`;

  return [
    {
      name: 'list_scheduled_tasks',
      kind: 'read',
      description: 'List the user’s scheduled tasks (prompts that run on their own on a schedule): id, name, schedule, next run, last result and settings.',
      parameters: { type: 'object', properties: { include_prompts: { type: 'boolean', description: 'Include each task’s full prompt' } } },
      summarize: () => 'scheduled tasks',
      async run(a) {
        const list = scheduler.list();
        if (!list.length) return { content: 'No scheduled tasks yet.' };
        return {
          content: list.map((t) => {
            const last = (t.runs || [])[0];
            return `- ${summary(t)}${last ? ` Last run: ${last.status} ${fmt(last.started)}${last.note ? ` (${last.note})` : ''}.` : ' Not run yet.'}${a.include_prompts ? `\n  Prompt: ${t.prompt.replace(/\n/g, '\n  ')}` : ''}`;
          }).join('\n'),
          meta: { count: list.length },
        };
      },
    },
    {
      name: 'create_scheduled_task',
      kind: 'schedule',
      description: 'Create a scheduled task: a prompt that runs on its own later, in a new agent session in a project folder, with no one watching. Use it when the user asks for something to happen regularly or at a later time ("every morning…", "remind me tomorrow…", "check nightly…"). The prompt must stand on its own: say everything the future run needs, because it starts without this conversation. The user approves it before it’s saved.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short name, e.g. "Morning catch-up"' },
          prompt: { type: 'string', description: 'What each run should do, fully self-contained' },
          ...SCHEDULE_PROPS,
          ...OPTION_PROPS,
        },
        required: ['name', 'prompt', 'schedule'],
      },
      summarize: (a) => `${a.name || ''}${a.schedule ? ` · ${a.schedule}${a.time ? ` ${a.time}` : ''}` : ''}`,
      async preview(a) {
        const f = build(a);
        return card('create', { enabled: true, sessionMode: 'new', ...f, schedule: f.schedule || normalizeSchedule({ kind: 'daily' }) }, null);
      },
      async run(a) {
        const f = applyProject(build(a));
        const t = scheduler.create(f);
        return { content: `Created scheduled task ${summary(t)}\nThe user can change, pause or run it from Scheduled in the sidebar.`, meta: { taskId: t.id, ...card('created', t, null) } };
      },
    },
    {
      name: 'update_scheduled_task',
      kind: 'schedule',
      description: 'Change a scheduled task: its name, prompt, schedule or settings, or pause/resume it with enabled. Only pass what changes.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'The task id (or its exact name)' },
          name: { type: 'string' },
          prompt: { type: 'string' },
          ...SCHEDULE_PROPS,
          ...OPTION_PROPS,
        },
        required: ['task_id'],
      },
      summarize: (a) => a.task_id,
      async preview(a) {
        const t = findTask(a.task_id);
        const f = build(a, t);
        return card('update', { ...t, ...f }, f);
      },
      async run(a) {
        const t = findTask(a.task_id);
        const u = scheduler.update(t.id, applyProject(build(a, t)));
        return { content: `Updated ${summary(u)}`, meta: { taskId: u.id, ...card('updated', u, null) } };
      },
    },
    {
      name: 'delete_scheduled_task',
      kind: 'schedule',
      description: 'Delete a scheduled task. Sessions from its past runs are kept. To stop it for a while instead, use update_scheduled_task with enabled: false.',
      parameters: { type: 'object', properties: { task_id: { type: 'string', description: 'The task id (or its exact name)' } }, required: ['task_id'] },
      summarize: (a) => a.task_id,
      async preview(a) { return card('delete', findTask(a.task_id), null); },
      async run(a) {
        const t = findTask(a.task_id);
        scheduler.remove(t.id);
        return { content: `Deleted scheduled task “${t.name}” (${t.id}).` };
      },
    },
    {
      name: 'run_scheduled_task',
      kind: 'schedule',
      description: 'Run a scheduled task now, in its own session (this doesn’t wait for it to finish). Use it to try a new task once.',
      parameters: { type: 'object', properties: { task_id: { type: 'string', description: 'The task id (or its exact name)' } }, required: ['task_id'] },
      summarize: (a) => a.task_id,
      async preview(a) { return card('run', findTask(a.task_id), null); },
      async run(a) {
        const t = findTask(a.task_id);
        const r = await scheduler.fire(t, 'manual');
        if (!r) return { content: `“${t.name}” is already running.`, isError: true };
        if (r.status === 'error') return { content: `“${t.name}” couldn’t start: ${r.note}`, isError: true };
        return { content: `Started “${t.name}” in a new session${r.sessionId ? ` (${r.sessionId})` : ''}. It runs on its own; check list_scheduled_tasks for the result.`, meta: { taskId: t.id, sessionId: r.sessionId } };
      },
    },
  ];
}

module.exports = { makeScheduledTools, parseTime, parseDays, scheduleFrom };
