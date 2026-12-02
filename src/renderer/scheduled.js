// Scheduled tasks: a list of tasks and an editor for one, in a modal.
// Tasks run in the main process (src/main/scheduler.js); this only shows and edits them.
import { h, icon, add } from './util.js';

const KINDS = [
  ['daily', 'Daily'], ['weekdays', 'Weekdays'], ['weekly', 'Weekly'], ['hourly', 'Hourly'],
  ['monthly', 'Monthly'], ['once', 'Once'], ['cron', 'Custom (cron)'], ['manual', 'Manually'],
];
const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const DAY_TITLES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const STATUS = {
  running: ['Running', 'run'], waiting: ['Needs approval', 'wait'], done: ['Finished', 'ok'],
  error: ['Failed', 'err'], stopped: ['Stopped', 'muted'], skipped: ['Skipped', 'muted'],
};
const EXAMPLES = [
  ['Morning catch-up', 'Summarize the commits from the last day and anything that looks risky.', { kind: 'weekdays', at: '09:00' }],
  ['Dependency check', 'Check for outdated or vulnerable dependencies and list what should be updated, with the commands to do it. Don’t change anything.', { kind: 'weekly', days: [1], at: '10:00' }],
  ['Nightly tests', 'Run the test suite. If anything fails, find the cause and explain it.', { kind: 'daily', at: '02:00' }],
];

function when(iso) {
  if (!iso) return '';
  const t = new Date(iso);
  const now = new Date();
  const mins = Math.round((t - now) / 60000);
  const time = t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (Math.abs(mins) < 1) return 'now';
  if (mins > 0 && mins < 60) return `in ${mins} min`;
  if (mins < 0 && mins > -60) return `${-mins} min ago`;
  if (sameDay(t, now)) return `today ${time}`;
  if (sameDay(t, tomorrow)) return `tomorrow ${time}`;
  if (sameDay(t, yesterday)) return `yesterday ${time}`;
  return `${t.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} ${time}`;
}
const fmtDur = (a, b) => {
  const s = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
};
const localInput = (d) => { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };

/**
 * @param {object} o
 * @param o.api, o.toast
 * @param {() => object} o.getConfig     current config (providers)
 * @param {() => object[]} o.getProjects
 * @param {string} [o.projectId]         default project for new tasks
 * @param {(id: string) => void} o.openSession
 * @param o.modes, o.efforts             permission modes and effort levels ({ id, label/long })
 * @param {object} [o.draft]             open the editor on a new task prefilled with this
 * @param {string} [o.editId]            open the editor on this task
 */
export function openScheduled(o) {
  const { api, toast } = o;
  let tasks = [];
  let editing = null; // null: the list; otherwise the task being edited (id null when new)

  const body = h('div.sched-body');
  const title = h('h2', 'Scheduled tasks');
  const headBtns = h('div.sched-head-btns');
  const foot = h('div.modal-foot');
  const backdrop = h('div.modal-backdrop');
  const modal = h('div.modal.sched-modal',
    h('div.modal-head', title, headBtns, h('button.btn.btn-icon', { title: 'Close', on: { click: () => close() } }, icon('x'))),
    body, foot);
  add(backdrop, modal);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (editing) { editing = null; render(); } else close(); }
  };
  document.addEventListener('keydown', onKey, true);
  const off = api.on('scheduled', (list) => { tasks = list; if (!editing) render(); else refreshHistory(); });
  function close() { off?.(); backdrop.remove(); document.removeEventListener('keydown', onKey, true); }
  document.getElementById('modal-root').append(backdrop);

  const act = (fn, done) => async (e) => {
    const btn = e?.currentTarget; if (btn) btn.disabled = true;
    try { const r = await fn(); if (done) toast(typeof done === 'function' ? done(r) : done); } catch (err) { toast(err.message, true); }
    if (btn) btn.disabled = false;
  };

  // ---------------------------------------------------------------- list

  function statusPill(r) {
    if (!r) return h('span.sched-pill.muted', 'Not run yet');
    const [label, cls] = STATUS[r.status] || [r.status, 'muted'];
    return h('span.sched-pill.' + cls, { title: r.note || '' }, r.status === 'running' ? h('span.sched-spin') : null, label, r.status === 'running' || r.status === 'waiting' ? '' : ` · ${when(r.ended || r.started)}`);
  }

  function renderList() {
    title.textContent = 'Scheduled tasks';
    headBtns.textContent = '';
    add(headBtns, h('button.btn.btn-sm.btn-primary', { on: { click: () => edit(null) } }, icon('plus'), 'New task'));
    foot.textContent = '';
    add(foot, h('div.sched-foot-note', icon('clock'), 'Tasks run while Operator is open, even in the background. Runs missed while the computer was asleep or Operator was closed run when it’s back.'));
    body.textContent = '';
    if (!tasks.length) {
      add(body, h('div.sched-empty',
        h('div.sched-empty-icon', icon('clock')),
        h('h3', 'Run prompts on a schedule'),
        h('p', 'A scheduled task starts a session on its own, in a project’s folder, with the model and permissions you choose. Start from an example or write your own.'),
        h('div.sched-examples', EXAMPLES.map(([name, prompt, schedule]) =>
          h('button.sched-example', { on: { click: () => edit(null, { name, prompt, schedule }) } }, h('strong', name), h('span', prompt))))));
      return;
    }
    const list = h('div.sched-list');
    for (const t of tasks) {
      const last = (t.runs || [])[0];
      const on = h('input.toggle', { type: 'checkbox', checked: t.enabled, title: t.enabled ? 'On' : 'Off' });
      on.addEventListener('change', act(() => api.scheduled.update(t.id, { enabled: on.checked })));
      const row = h('div.sched-row' + (t.enabled ? '' : '.off'),
        h('div.sched-main', { on: { click: () => edit(t) } },
          h('div.sched-name', t.name),
          h('div.sched-meta', h('span', t.describe), t.enabled && t.nextRunAt ? h('span', `Next ${when(t.nextRunAt)}`) : !t.enabled ? h('span', 'Off') : null),
          h('div.sched-status', statusPill(last), last?.sessionId ? h('button.sched-link', { on: { click: (e) => { e.stopPropagation(); close(); o.openSession(last.sessionId); } } }, 'Open session') : null)),
        h('div.sched-actions',
          h('button.btn.btn-sm', { disabled: t.running, title: t.running ? 'Already running' : 'Run it now', on: { click: act(() => api.scheduled.run(t.id), 'Started') } }, t.running ? h('span.sched-spin') : icon('send'), 'Run now'),
          on));
      add(list, row);
    }
    add(body, list);
  }

  // ---------------------------------------------------------------- editor

  let refreshHistory = () => {};

  function edit(task, preset) {
    const cfg = o.getConfig();
    const projects = o.getProjects();
    const t = structuredClone(task || {
      id: null, name: '', prompt: '', enabled: true, schedule: { kind: 'daily', at: '09:00' },
      projectId: o.projectId || projects[0]?.id || null, providerId: cfg.activeProviderId || null, model: '',
      mode: 'acceptEdits', reasoningEffort: 'default', sessionMode: 'new', notify: 'always', catchUp: true, timeLimitMin: 0, runs: [],
    });
    if (preset) Object.assign(t, structuredClone(preset));
    editing = t;
    // Keep what each kind needs, so switching kinds back and forth doesn't lose a field.
    const sch = { at: '09:00', minute: 0, every: 1, days: [1], day: 1, date: localInput(new Date(Date.now() + 3600e3)), cron: '0 9 * * 1-5', ...t.schedule };

    title.textContent = task ? 'Edit task' : 'New scheduled task';
    headBtns.textContent = '';
    body.textContent = '';

    const name = h('input.input', { value: t.name, placeholder: 'Morning catch-up', maxlength: 120 });
    const prompt = h('textarea.textarea.sched-prompt', { rows: 5, placeholder: 'What should the agent do each time? It starts fresh (unless it continues one session), so say everything it needs.' });
    prompt.value = t.prompt;

    // Schedule
    const kind = h('select.select', KINDS.map(([v, l]) => h('option', { value: v }, l)));
    kind.value = sch.kind;
    const kindFields = h('div.sched-kind-fields');
    const preview = h('div.sched-preview');
    const timeIn = () => { const i = h('input.input.sched-time', { type: 'time', value: sch.at }); i.addEventListener('input', () => { sch.at = i.value; updatePreview(); }); return i; };
    function renderKind() {
      kindFields.textContent = '';
      const k = kind.value;
      if (k === 'daily' || k === 'weekdays') add(kindFields, h('span.sched-at', 'at'), timeIn());
      if (k === 'weekly') {
        const days = h('div.sched-days', DAYS.map((d, i) => {
          const b = h('button.sched-day' + (sch.days.includes(i) ? '.on' : ''), { type: 'button', title: DAY_TITLES[i] }, d);
          b.addEventListener('click', () => {
            sch.days = sch.days.includes(i) ? sch.days.filter((x) => x !== i) : [...sch.days, i].sort();
            b.classList.toggle('on', sch.days.includes(i)); updatePreview();
          });
          return b;
        }));
        add(kindFields, days, h('span.sched-at', 'at'), timeIn());
      }
      if (k === 'hourly') {
        const every = h('select.select', [1, 2, 3, 4, 6, 8, 12].map((n) => h('option', { value: n }, n === 1 ? 'Every hour' : `Every ${n} hours`)));
        every.value = String(sch.every);
        every.addEventListener('change', () => { sch.every = +every.value; updatePreview(); });
        const min = h('input.input.sched-num', { type: 'number', min: 0, max: 59, value: sch.minute });
        min.addEventListener('input', () => { sch.minute = min.value === '' ? 0 : +min.value; updatePreview(); });
        add(kindFields, every, h('span.sched-at', 'at minute'), min);
      }
      if (k === 'monthly') {
        const day = h('input.input.sched-num', { type: 'number', min: 1, max: 31, value: sch.day });
        day.addEventListener('input', () => { sch.day = +day.value; updatePreview(); });
        add(kindFields, h('span.sched-at', 'on day'), day, h('span.sched-at', 'at'), timeIn());
      }
      if (k === 'once') {
        const dt = h('input.input', { type: 'datetime-local', value: sch.date });
        dt.addEventListener('input', () => { sch.date = dt.value; updatePreview(); });
        add(kindFields, dt);
      }
      if (k === 'cron') {
        const cron = h('input.input.mono.sched-cron', { value: sch.cron, placeholder: 'minute hour day month weekday', spellcheck: false });
        cron.addEventListener('input', () => { sch.cron = cron.value; updatePreview(); });
        add(kindFields, cron);
      }
      updatePreview();
    }
    const currentSchedule = () => {
      const k = kind.value;
      return { kind: k, ...(['daily', 'weekdays', 'weekly', 'monthly'].includes(k) ? { at: sch.at } : {}), ...(k === 'weekly' ? { days: sch.days } : {}),
        ...(k === 'hourly' ? { minute: sch.minute, every: sch.every } : {}), ...(k === 'monthly' ? { day: sch.day } : {}),
        ...(k === 'once' ? { date: sch.date ? new Date(sch.date).toISOString() : '' } : {}), ...(k === 'cron' ? { cron: sch.cron } : {}) };
    };
    let pv = 0;
    async function updatePreview() {
      const n = ++pv;
      if (kind.value === 'manual') { preview.className = 'sched-preview'; preview.textContent = 'Runs only when you click Run now.'; return; }
      try {
        const r = await api.scheduled.preview(currentSchedule());
        if (n !== pv) return;
        preview.className = 'sched-preview';
        preview.textContent = '';
        add(preview, h('strong', r.describe), r.next.length ? ` · next ${r.next.map((x) => when(x)).join(', ')}` : ' · no upcoming runs');
      } catch (e) { if (n === pv) { preview.className = 'sched-preview err'; preview.textContent = e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); } }
    }
    kind.addEventListener('change', () => { sch.kind = kind.value; renderKind(); });
    if (sch.kind === 'once' && t.schedule.date) sch.date = localInput(new Date(t.schedule.date));

    // Where and how
    const project = h('select.select', projects.map((p) => h('option', { value: p.id }, p.name + (p.cwd && !p.isDefault ? `  ·  ${p.cwd.split('/').filter(Boolean).pop()}` : ''))));
    project.value = t.projectId || projects[0]?.id || '';
    const provider = h('select.select', cfg.providers.map((p) => h('option', { value: p.id }, p.name || p.baseURL)));
    provider.value = t.providerId && cfg.providers.some((p) => p.id === t.providerId) ? t.providerId : (cfg.activeProviderId || cfg.providers[0]?.id || '');
    const listId = 'sched-models-' + Math.random().toString(36).slice(2);
    const modelList = h('datalist', { id: listId });
    const model = h('input.input.mono', { list: listId, value: t.model || '', spellcheck: false });
    const fillModels = async () => {
      const p = cfg.providers.find((x) => x.id === provider.value);
      model.placeholder = p?.defaultModel ? `${p.defaultModel} (provider default)` : 'Provider default';
      modelList.textContent = '';
      try { const ms = await api.models.list(provider.value); add(modelList, (ms || []).slice(0, 300).map((m) => h('option', { value: typeof m === 'string' ? m : m.id }))); } catch {}
    };
    provider.addEventListener('change', fillModels);
    fillModels();
    const mode = h('select.select', o.modes.map((m) => h('option', { value: m.id }, m.long || m.label)));
    mode.value = t.mode;
    const modeNote = h('div.help');
    const updateModeNote = () => {
      modeNote.textContent = mode.value === 'default' ? 'Runs stop and wait whenever the agent asks for approval; you’ll get a notification.'
        : mode.value === 'acceptEdits' ? 'File edits are made without asking. Runs stop and wait if the agent wants to run a command.'
          : mode.value === 'plan' ? 'Read-only: good for reports and reviews.'
            : 'Commands and edits run without asking, with nobody watching. Only for prompts you trust.';
      modeNote.classList.toggle('warn', mode.value === 'bypass');
    };
    mode.addEventListener('change', updateModeNote); updateModeNote();
    const effort = h('select.select', o.efforts.map((e) => h('option', { value: e.id }, e.label)));
    effort.value = t.reasoningEffort || 'default';
    const sessionMode = h('select.select', h('option', { value: 'new' }, 'A new session each run'), h('option', { value: 'continue' }, 'Keep adding to the same session'));
    sessionMode.value = t.sessionMode;
    const notify = h('select.select', h('option', { value: 'always' }, 'When it finishes or fails'), h('option', { value: 'failure' }, 'Only when it fails'), h('option', { value: 'never' }, 'Never'));
    notify.value = t.notify;
    const catchUp = h('input.toggle', { type: 'checkbox', checked: t.catchUp });
    const enabled = h('input.toggle', { type: 'checkbox', checked: t.enabled });
    const limit = h('input.input.sched-num', { type: 'number', min: 0, max: 1440, value: t.timeLimitMin || 0 });

    const field = (label, control, help) => h('div.field', h('label', label), control, help ? (typeof help === 'string' ? h('div.help', help) : help) : null);
    const inline = (label, sub, control) => h('div.field-inline', h('div.fi-text', label, sub ? h('small', sub) : null), control);
    const history = h('div.sched-history');
    refreshHistory = () => {
      const cur = tasks.find((x) => x.id === t.id);
      history.textContent = '';
      if (!cur?.runs?.length) return;
      add(history, h('h3.sched-h', 'Recent runs'), cur.runs.slice(0, 12).map((r) => h('div.sched-run',
        statusPill(r),
        h('span.sched-run-meta', `${r.trigger === 'manual' ? 'Run by you' : r.trigger === 'catch-up' ? 'Missed run' : 'On schedule'} · ${new Date(r.started).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${r.ended ? ` · ${fmtDur(r.started, r.ended)}` : ''}`),
        r.note ? h('span.sched-run-note', { title: r.note }, r.note) : null,
        r.sessionId ? h('button.sched-link', { on: { click: () => { close(); o.openSession(r.sessionId); } } }, 'Open') : null)));
    };

    add(body, h('div.sched-form',
      field('Name', name),
      field('Prompt', prompt),
      h('h3.sched-h', 'Schedule'),
      h('div.sched-kind', kind, kindFields),
      preview,
      h('h3.sched-h', 'Where and how'),
      h('div.sched-grid',
        field('Project', project, h('div.help', 'Works in ', h('span.mono', (projects.find((p) => p.id === project.value)?.cwd || '').replace(/^\/Users\/[^/]+/, '~')))),
        field('Each run', sessionMode),
        field('Provider', provider),
        field('Model', h('div', model, modelList)),
        field('Permissions', mode, modeNote),
        field('Effort', effort)),
      h('h3.sched-h', 'Options'),
      inline('On', 'Turn off to pause the schedule (you can still run it by hand)', enabled),
      inline('Run missed runs', 'If the computer was asleep or Operator was closed at run time, run once when it’s back', catchUp),
      inline('Notify me', null, notify),
      inline('Time limit', 'Stop a run after this many minutes (0: no limit)', limit),
      history));
    refreshHistory();
    renderKind();

    foot.textContent = '';
    const save = h('button.btn.btn-primary', task ? 'Save' : 'Create task');
    const collect = () => ({
      name: name.value, prompt: prompt.value, schedule: currentSchedule(), projectId: project.value || null,
      providerId: provider.value || null, model: model.value.trim() || null, mode: mode.value, reasoningEffort: effort.value,
      sessionMode: sessionMode.value, notify: notify.value, catchUp: catchUp.checked, enabled: enabled.checked, timeLimitMin: +limit.value || 0,
    });
    save.addEventListener('click', act(async () => {
      if (t.id) await api.scheduled.update(t.id, collect()); else await api.scheduled.create(collect());
      tasks = await api.scheduled.list();
      editing = null; render();
    }, task ? 'Saved' : 'Task created'));
    add(foot,
      task ? h('button.btn.btn-danger.btn-sm', { on: { click: act(async () => {
        if (!confirm(`Delete “${t.name}”? Its past sessions are kept.`)) return;
        await api.scheduled.delete(t.id); tasks = await api.scheduled.list(); editing = null; render();
      }) } }, icon('trash'), 'Delete') : null,
      h('div', { style: { flex: 1 } }),
      task ? h('button.btn', { disabled: task.running, on: { click: act(() => api.scheduled.run(t.id), 'Started') } }, 'Run now') : null,
      h('button.btn', { on: { click: () => { editing = null; render(); } } }, 'Cancel'),
      save);
    (task ? name : prompt).focus();
  }

  function render() { if (!editing) renderList(); }

  api.scheduled.list().then((list) => {
    tasks = list;
    const task = o.editId && tasks.find((t) => t.id === o.editId);
    if (task) edit(task); else if (o.draft) edit(null, o.draft); else render();
  }).catch((e) => toast(e.message, true));
  add(body, h('div.insp-empty', 'Loading…'));
}
