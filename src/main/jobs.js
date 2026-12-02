'use strict';
// Background jobs: shells started with run_in_background and sub-agents started with
// task run_in_background. They keep running while the main agent works (or sits idle),
// show up in the UI, and report back to the model when they finish.

const MAX_PROGRESS_LINES = 40;

class Jobs {
  /**
   * @param {object} o
   * @param {(jobs: object[]) => void} o.onChange  UI updates (throttled)
   * @param {(job: object) => void} o.onFinish     called once when a job ends on its own
   */
  constructor({ onChange = () => {}, onFinish = () => {} } = {}) {
    this.map = new Map();
    this.seq = 0;
    this.onChange = onChange;
    this.onFinish = onFinish;
    this.changeTimer = null;
  }

  /** kind: 'agent' | 'shell'. cancel(): stops the work. Returns the job. */
  /** foreground: a sub-agent the main agent is waiting on (stoppable, but its result is returned directly). */
  /** direct: a sub-agent the user messaged; it reports when it ends even if it first ran in the foreground. */
  start({ kind, label, detail = '', cancel = () => {}, id, toolCallId = null, foreground = false, model = '', provider = '', messages = null, direct = null, steps = 0 }) {
    const job = {
      id: id || `${kind === 'agent' ? 'task' : 'sh'}_${++this.seq}`,
      kind, label: String(label || detail || kind).slice(0, 120), detail: String(detail).slice(0, 4000), toolCallId, foreground,
      status: 'running', started: Date.now(), ended: null,
      progress: [], steps, result: null, notified: false, cancel, inbox: [], direct, // inbox: messages the user sent a running sub-agent
      model, provider, messages, // a sub-agent's model and its live conversation (for the transcript view)
    };
    job.done = new Promise((resolve) => { job.resolveDone = resolve; });
    this.map.set(job.id, job);
    this.changed(true);
    return job;
  }

  get(id) { return this.map.get(id); }

  /** Adds a progress line (a sub-agent step, or a shell's latest output line). */
  progress(id, line, { step = false } = {}) {
    const job = this.map.get(id);
    if (!job || job.status !== 'running') return;
    const text = String(line || '').replace(/\s+$/, '');
    if (!text) return;
    if (step) job.steps++;
    job.progress.push(text.slice(0, 300));
    if (job.progress.length > MAX_PROGRESS_LINES) job.progress.splice(0, job.progress.length - MAX_PROGRESS_LINES);
    this.changed();
  }

  /** status: 'done' | 'failed' | 'cancelled'. */
  finish(id, { status = 'done', result = '' } = {}) {
    const job = this.map.get(id);
    if (!job || job.status !== 'running') return;
    job.status = status;
    job.result = String(result ?? '');
    job.ended = Date.now();
    job.resolveDone(job);
    this.changed(true);
    if (status !== 'cancelled' && (!job.foreground || job.direct)) this.onFinish(job);
  }

  cancel(id) {
    const job = this.map.get(id);
    if (!job || job.status !== 'running') return false;
    try { job.cancel(); } catch {}
    this.finish(id, { status: 'cancelled', result: 'Cancelled.' });
    return true;
  }

  /** Drops a job that has ended from the list (its sub-agent was deleted). */
  remove(id) {
    const job = this.map.get(id);
    if (!job || job.status === 'running') return false;
    this.map.delete(id);
    this.changed(true);
    return true;
  }

  cancelAll() { for (const j of this.map.values()) if (j.status === 'running') this.cancel(j.id); }

  running() { return [...this.map.values()].filter((j) => j.status === 'running'); }

  /** Serializable view for the UI and for task_output. */
  list() {
    return [...this.map.values()].map((j) => ({
      id: j.id, kind: j.kind, label: j.label, detail: j.detail, status: j.status, toolCallId: j.toolCallId, foreground: j.foreground,
      model: j.model, provider: j.provider,
      started: j.started, ended: j.ended, steps: j.steps,
      last: j.progress[j.progress.length - 1] || '', progress: j.progress.slice(-8),
      result: j.result == null ? null : j.result.slice(0, 4000),
    }));
  }

  changed(now = false) {
    if (now) { clearTimeout(this.changeTimer); this.changeTimer = null; this.onChange(this.list()); return; }
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => { this.changeTimer = null; this.onChange(this.list()); }, 250);
  }
}

const secs = (j) => Math.round(((j.ended || Date.now()) - j.started) / 1000);

/** Human-readable status for the model. */
function describeJob(j, { full = false } = {}) {
  const kind = j.kind === 'agent' ? 'sub-agent' : 'shell';
  const head = `${j.id} (${kind}: ${j.label}) — ${j.status}${j.status === 'running' ? ` for ${secs(j)}s` : ` after ${secs(j)}s`}${j.kind === 'agent' && j.steps ? `, ${j.steps} steps` : ''}`;
  if (!full) return head;
  const parts = [head];
  if (j.status === 'running' && j.progress.length) parts.push(`Latest progress:\n${j.progress.slice(-8).join('\n')}`);
  if (j.result != null && j.status !== 'running') parts.push(`${j.kind === 'agent' ? 'Report' : 'Output (tail)'}:\n${j.result.length > 20000 ? j.result.slice(0, 20000) + '\n…[truncated]' : j.result || '(empty)'}`);
  return parts.join('\n\n');
}

module.exports = { Jobs, describeJob };
